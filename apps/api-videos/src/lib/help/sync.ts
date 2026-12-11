/**
 * Help sync (wiki AUN-ADMIN-HELP, AH-22; owner decisions AH-D3 and AH-D4, 2026-12-09).
 *
 * The admin guide is written only in the wiki (AlUmmahNowWiki help/<app>/{en,ar}). On every merge to its
 * main branch the wiki builds help-dist and publishes it to its public `help-dist` branch. This job copies
 * it into this environment's global_settings bucket, where admin-api serves it to admin-web: a merged wiki
 * change shows on QA, stage and production within 15 minutes, with no release.
 *
 *   checkHelpWiki  every 5 minutes (the api-videos live-sweep cron): which commit help-dist is at (one
 *                  conditional request to GitHub's API) and its manifest when that changed; queues a sync
 *                  when the wiki's commit is not the one this admin shows
 *   help.sync      the admin job, one queue delivery per step:
 *                    manifest  read and check the manifest; stop when this admin already shows its commit
 *                    download  both language bundles, each checked against the manifest's SHA-256
 *                    check     the format, the same pages in both languages, every help id the admin uses
 *                    pictures  copy the pictures this admin does not have yet (20 per delivery)
 *                    switch    point current.json at the new copy; keep the previous copy, delete older ones
 *
 * Every file is read at that help-dist commit, so one run never mixes two builds; when GitHub's API does not
 * answer, the branch is read and a file from another build starts the run again from the manifest. One run
 * works at a time (a lease in search_meta). A failed check stops the run at once (retrying cannot fix the
 * wiki's content) and the admin keeps showing the last good copy. A wiki that cannot be read is retried by
 * the queue, then flagged on the Errors page with "Sync now"; an Errors item closes itself once the admin
 * shows what the wiki has. The wiki is public input: nothing here sends a token, and everything read from it
 * is checked (sizes, hashes, the format, links and routes) before it is stored or shown.
 */
import {
	ADMIN_HELP_DIST_HEAD_URL,
	ADMIN_HELP_DIST_URL,
	ADMIN_HELP_LOCALES,
	adminHelpDistUrl,
	adminHelpDistUrlAt,
	adminHelpKeys,
	checkHelpBundles,
	checkHelpManifest,
	emptyHelpSyncProgress,
	isHelpCommit,
	reportNeedsAction,
	resolveNeedsAction,
	type AdminHelpApp,
	type AdminJob,
	type ErrorReporterEnv,
	type ExecutionContextLike,
	type AdminHelpCheckStatus,
	type AdminHelpManifest,
	type AdminHelpPointer,
	type AdminHelpStepState,
	type AdminHelpSyncProgress,
	type AdminHelpSyncStep,
} from '@al-ummah/shared-types';
import { ADMIN_JOB_MAX_ATTEMPTS, createJob, getJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';

export interface HelpSyncEnv extends JobEnv {
	global_settings?: R2Bucket;
	/** Where help-dist is read from; unset: the wiki's public help-dist branch, pinned to its newest commit. The local stack and tests set it. */
	HELP_DIST_URL?: string;
}

export const HELP_SYNC_JOB = 'help.sync' as const;
export const HELP_SYNC_TARGET = { kind: 'video', id: 'help-sync' } as const;
/** The Errors page item of a sync that gave up or a copy that failed its check (one item, whatever the run). */
export const HELP_SYNC_NEEDS_ACTION_KEY = 'help-sync';

const APP: AdminHelpApp = 'videos-admin';
const keys = adminHelpKeys(APP);
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const MAX_PICTURE_BYTES = 2 * 1024 * 1024;
const PICTURES_PER_STEP = 20;
/** Each GitHub request gives up after this long (the queue retries the step). */
const FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_HEAD_BACKOFF_MS = 30 * 60_000;
const MAX_HEAD_BACKOFF_MS = 60 * 60_000;
/** GitHub's API refuses requests without a User-Agent. A generic name: nothing here identifies a person. */
const USER_AGENT = 'al-ummah-admin-help-sync';
/**
 * When GitHub's API cannot say which commit help-dist is at, the files are read from the branch on
 * raw.githubusercontent.com, which caches each file for up to 5 minutes: a manifest and a bundle read a moment
 * apart can come from two builds. The run then starts again from the manifest a minute later, up to 10 times.
 */
const CACHE_WAIT_SECONDS = 60;
const CACHE_WAIT_TRIES = 10;
/** The scheduled check does not queue a run again within this long of one that failed on the same wiki commit. */
export const HELP_SYNC_FAILED_PAUSE_MS = 30 * 60_000;
/** Scheduled checks in a row that could not read the wiki before a run is queued (so the failure is flagged). */
const CHECK_FAILURES_BEFORE_RUN = 3;
const LOG_LINES = 40;
/**
 * One run at a time: a row in search_meta (by its primary key) names the run at work. Each step renews it; a
 * run that ends frees it; one that stopped without freeing it (a Worker evicted) loses it after 15 minutes.
 */
export const HELP_SYNC_LEASE_KEY = 'help-sync:lease';
const LEASE_MS = 15 * 60_000;
const ACTIVE = new Set(['queued', 'running', 'retrying']);
/** A lease whose run is not in admin_jobs yet is a start still creating it: left alone this long. */
const LEASE_STARTING_MS = 60_000;
/** A run that finds another at work waits this long and asks again (the lease lapses after 15 minutes at most). */
const LEASE_WAIT_SECONDS = 60;
/** At most this much of an error reaches the job's record and the Errors page. */
const MAX_ERROR_CHARS = 2000;

interface SyncParams {
	step: AdminHelpSyncStep;
	/** "Sync now": copy the wiki again even when this admin shows its commit */
	force?: boolean;
	commit?: string;
	/** The help-dist commit every file is read at (unset: the branch, when GitHub's API did not answer) */
	head?: string;
	/** When this run read the manifest: a copy switched to after that by another run is not replaced */
	since?: string;
	/** Runs restarted from the manifest (GitHub's cache mid-change, a copy removed meanwhile) */
	tries?: number;
	/** Pictures handled so far */
	pictures?: number;
}

/** A copy that cannot be used: the run stops without retries. */
class HelpCheckFailed extends Error {
	constructor(message: string) {
		super(message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message);
	}
}
/** Files from two builds, or storage changed under the run: start again from the manifest shortly. */
class HelpRestart extends Error {}

function bucketOf(env: HelpSyncEnv): R2Bucket {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	return env.global_settings;
}

async function readJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
	const obj = await bucket.get(key);
	if (!obj) return null;
	try {
		return (await obj.json()) as T;
	} catch {
		return null;
	}
}

export const readHelpPointer = (env: HelpSyncEnv) => (env.global_settings ? readJson<AdminHelpPointer>(env.global_settings, keys.current) : Promise.resolve(null));
export const readHelpCheckStatus = (env: HelpSyncEnv) => (env.global_settings ? readJson<AdminHelpCheckStatus>(env.global_settings, keys.status) : Promise.resolve(null));

/** A GitHub request: never from a cache, never longer than 15 seconds. */
function fetchGithub(url: string, headers: Record<string, string> = {}): Promise<Response> {
	return fetch(url, { headers: { 'user-agent': USER_AGENT, ...headers }, cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) } as RequestInit);
}

/** A help-dist file: at `head` when it is known (a commit's files never change), else on the branch. */
function distUrl(env: HelpSyncEnv, file: string, head: string | null | undefined): string {
	if (env.HELP_DIST_URL) return adminHelpDistUrl(APP, file, env.HELP_DIST_URL);
	return head ? adminHelpDistUrlAt(head, APP, file) : adminHelpDistUrl(APP, file, ADMIN_HELP_DIST_URL);
}

/** A 403 can also be a permissions error. A secondary limit may only be identified by its message. */
async function headRetryAt(res: Response, now: number): Promise<number | undefined> {
	if (res.status !== 403 && res.status !== 429) return undefined;
	const retryAfter = res.headers.get('retry-after');
	const remaining = res.headers.get('x-ratelimit-remaining');
	const reset = res.headers.get('x-ratelimit-reset');
	const primaryExhausted = remaining === '0';
	const limitedByHeaders = retryAfter !== null || primaryExhausted;
	if (res.status === 403 && !limitedByHeaders) {
		const message = new TextDecoder().decode(await readLimitedBody(res, 4096, 'the GitHub 403 response'));
		if (!/rate[ -]limit/i.test(message)) throw new Error('GitHub answered 403 for the help-dist commit');
	} else {
		await res.body?.cancel().catch(() => undefined);
	}
	let until = Number.NaN;
	if (retryAfter !== null) {
		const trimmed = retryAfter.trim();
		const retryAt = /^\d+$/.test(trimmed) ? now + Number(trimmed) * 1000 : Date.parse(trimmed);
		if (retryAt > now) until = retryAt;
	} else if (primaryExhausted && reset !== null) {
		const resetAt = Number(reset) * 1000;
		if (resetAt > now) until = resetAt;
	}
	return until > now ? Math.min(until, now + MAX_HEAD_BACKOFF_MS) : now + DEFAULT_HEAD_BACKOFF_MS;
}

const STATUS_CAS_ATTEMPTS = 4;

/**
 * Update status.json with R2 conditional put (ETag CAS) while preserving any active head rate-limit
 * deadline written concurrently (for example by a dispatched worker while checkHelpWiki is finishing).
 */
async function writeHelpCheckStatus(
	bucket: R2Bucket,
	buildNext: (current: AdminHelpCheckStatus | null) => AdminHelpCheckStatus,
	now: number,
): Promise<AdminHelpCheckStatus> {
	for (let attempt = 0; attempt < STATUS_CAS_ATTEMPTS; attempt++) {
		const obj = await bucket.get(keys.status);
		let current: AdminHelpCheckStatus | null = null;
		if (obj) {
			try {
				current = (await obj.json()) as AdminHelpCheckStatus;
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
				current = null;
			}
		}
		const next = buildNext(current);
		const activeCurrent = current?.headRateLimitedUntil && current.headRateLimitedUntil > now ? current.headRateLimitedUntil : 0;
		const activeNext = next.headRateLimitedUntil && next.headRateLimitedUntil > now ? next.headRateLimitedUntil : 0;
		const mergedUntil = Math.max(activeCurrent, activeNext);
		if (mergedUntil > now) next.headRateLimitedUntil = mergedUntil;
		else delete next.headRateLimitedUntil;
		const onlyIf = obj ? { etagMatches: obj.etag } : { etagDoesNotMatch: '*' };
		const saved = await bucket.put(keys.status, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf });
		if (saved) return next;
	}
	throw new Error('Could not save help check status after concurrent updates');
}

/** Persist a newly discovered head rate-limit deadline before any manifest read or queue dispatch. */
async function saveHeadRateLimit(
	bucket: R2Bucket,
	prev: AdminHelpCheckStatus | null,
	pointer: AdminHelpPointer | null,
	until: number | undefined,
	now: number,
): Promise<void> {
	if (!until || until <= now || until === prev?.headRateLimitedUntil) return;
	await writeHelpCheckStatus(
		bucket,
		(current) => {
			const base = current ?? prev;
			return base
				? { ...base, headRateLimitedUntil: until }
				: { checkedAt: new Date(now).toISOString(), head: null, headEtag: null, etag: null, commit: pointer?.commit ?? null, result: 'queued', error: null, failures: 0, headRateLimitedUntil: until };
		},
		now,
	);
	logger.info('[HelpSync] GitHub rate limited the help-dist commit check; reading the branch', { retryAt: new Date(until).toISOString() });
}

interface DistHeadResult {
	pin: { head: string; etag: string | null; unchanged: boolean } | null;
	headRateLimitedUntil?: number;
}

/** A missing pin means the caller reads the branch instead (local stack, rate limit or outage). */
async function readDistHead(env: HelpSyncEnv, known: AdminHelpCheckStatus | null, now: number): Promise<DistHeadResult> {
	if (env.HELP_DIST_URL) return { pin: null };
	if (known?.headRateLimitedUntil > now) return { pin: null, headRateLimitedUntil: known.headRateLimitedUntil };
	const prev = isHelpCommit(known?.commit) && isHelpCommit(known?.head) ? { head: known.head, etag: known.headEtag ?? null } : null;
	try {
		const res = await fetchGithub(ADMIN_HELP_DIST_HEAD_URL, { accept: 'application/vnd.github.sha', ...(prev?.etag ? { 'if-none-match': prev.etag } : {}) });
		if (res.status === 304 && prev) return { pin: { ...prev, unchanged: true } };
		const headRateLimitedUntil = await headRetryAt(res, now);
		if (headRateLimitedUntil) return { pin: null, headRateLimitedUntil };
		const text = new TextDecoder().decode(await readBody(res, 200, 'the help-dist commit')).trim();
		if (!isHelpCommit(text)) throw new Error('GitHub did not answer with a commit');
		return { pin: { head: text, etag: res.headers.get('etag'), unchanged: prev?.head === text } };
	} catch (error) {
		logger.warn('[HelpSync] Could not read the help-dist commit; reading the branch', { error: error instanceof Error ? error.message : String(error) });
		return { pin: null };
	}
}

/** The body, read as a stream and given up on as soon as it is more than `max` bytes. */
async function readBody(res: Response, max: number, what: string): Promise<ArrayBuffer> {
	if (!res.ok) {
		await res.body?.cancel().catch(() => undefined);
		throw new Error(`GitHub answered ${res.status} for ${what}`);
	}
	return readLimitedBody(res, max, what);
}

async function readLimitedBody(res: Response, max: number, what: string): Promise<ArrayBuffer> {
	const tooBig = () => new HelpCheckFailed(`${what} is more than the ${max} bytes this admin reads`);
	if (Number(res.headers.get('content-length') ?? 0) > max) {
		await res.body?.cancel().catch(() => undefined);
		throw tooBig();
	}
	if (!res.body) return new ArrayBuffer(0);
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel().catch(() => undefined);
			throw tooBig();
		}
		chunks.push(value);
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out.buffer;
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A WebP file starts RIFF <size> WEBP: anything else is not stored or served as a picture. */
function isWebp(data: ArrayBuffer): boolean {
	const b = new Uint8Array(data, 0, Math.min(12, data.byteLength));
	const at = (i: number, s: string) => [...s].every((ch, j) => b[i + j] === ch.charCodeAt(0));
	return b.length === 12 && at(0, 'RIFF') && at(8, 'WEBP');
}

// ── The lease: one run at a time ─────────────────────────────────────────────────────────────────

function leaseDb(env: HelpSyncEnv) {
	if (!env.SEARCH_DB) throw new Error('SEARCH_DB is not bound');
	return env.SEARCH_DB;
}

const changes = (res: unknown) => Number((res as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);

/** Takes the lease for `holder` when it is free, lapsed, or held by `stale` (a run that ended). Atomic. */
async function takeLease(env: HelpSyncEnv, holder: string, now: number, stale: string): Promise<boolean> {
	const res = await leaseDb(env)
		.prepare(
			`INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			 WHERE search_meta.value IN (excluded.value, '', ?) OR search_meta.updated_at < ?`,
		)
		.bind(HELP_SYNC_LEASE_KEY, holder, now, stale, now - LEASE_MS)
		.run();
	return changes(res) > 0;
}

/** Renews the lease while `holder` still has it; false when it was lost (lapsed and taken by another run). */
async function renewLease(env: HelpSyncEnv, holder: string, now = Date.now()): Promise<boolean> {
	return changes(await leaseDb(env).prepare('UPDATE search_meta SET updated_at = ? WHERE key = ? AND value = ?').bind(now, HELP_SYNC_LEASE_KEY, holder).run()) > 0;
}

async function releaseLease(env: HelpSyncEnv, holder: string): Promise<void> {
	await leaseDb(env)
		.prepare("UPDATE search_meta SET value = '', updated_at = ? WHERE key = ? AND value = ?")
		.bind(Date.now(), HELP_SYNC_LEASE_KEY, holder)
		.run()
		.catch((error: unknown) => logger.warn('[HelpSync] Could not free the lease (it lapses in 15 minutes)', { holder, error: error instanceof Error ? error.message : String(error) }));
}

/** Frees the lease a help.sync run holds: when it is cancelled or failed by the queue (lib/admin/jobs.ts, index.ts). */
export const releaseHelpSyncLease = (env: HelpSyncEnv, jobId: string) => releaseLease(env, jobId);

interface LeaseRow {
	holder: string;
	at: number;
	/** The holder's job, or null while a start is still creating it (or it never was) */
	job: AdminJob | null;
}

/** Who holds the lease (null when it is free or lapsed), with their job. */
async function leaseHolder(env: HelpSyncEnv, now = Date.now()): Promise<LeaseRow | null> {
	const row = await leaseDb(env).prepare('SELECT value, updated_at FROM search_meta WHERE key = ?').bind(HELP_SYNC_LEASE_KEY).first<{ value: string; updated_at: number }>();
	if (!row?.value || Number(row.updated_at) < now - LEASE_MS) return null;
	return { holder: row.value, at: Number(row.updated_at), job: await getJob(env, row.value) };
}

/** Whether a holder is at work: its job is active, or it is a start that has not created its job yet. */
const atWork = (h: LeaseRow, now: number) => (h.job ? ACTIVE.has(h.job.status) : now - h.at < LEASE_STARTING_MS);

/**
 * The one way a run or a start gets the lease: renewed when `holder` has it; taken when it is free, lapsed, or
 * held by a run that ended (or a start that never created its job); 'busy' while another run is at work.
 */
async function claimLease(env: HelpSyncEnv, holder: string, now = Date.now()): Promise<'renewed' | 'taken' | 'busy'> {
	if (await renewLease(env, holder, now)) return 'renewed';
	const current = await leaseHolder(env, now);
	if (current && current.holder !== holder && atWork(current, now)) return 'busy';
	return (await takeLease(env, holder, now, current?.holder ?? '')) ? 'taken' : 'busy';
}

// ── Progress (the job's result, shown on Help status and the runbook) ───────────────────────────

function progressOf(job: AdminJob, from: string | null): AdminHelpSyncProgress {
	const r = job.result as Partial<AdminHelpSyncProgress> | null;
	if (r && Array.isArray(r.steps) && Array.isArray(r.log)) return structuredClone(r as AdminHelpSyncProgress);
	return emptyHelpSyncProgress(APP, from);
}

function mark(p: AdminHelpSyncProgress, id: AdminHelpSyncStep, state: AdminHelpStepState, detail: string | null = null): void {
	const s = p.steps.find((x) => x.id === id);
	if (!s) return;
	s.state = state;
	s.detail = detail;
	s.at = new Date().toISOString();
}

/** A run (re)starting at the manifest: every step is to do again. The log is kept. */
function restart(p: AdminHelpSyncProgress): void {
	for (const s of p.steps) Object.assign(s, { state: 'pending', detail: null, at: null });
	// Not known until the manifest is read again (a failure before then is not a failure of the last commit)
	p.commit = null;
	p.pages = null;
	p.pictures = null;
	p.unchanged = false;
}

function note(p: AdminHelpSyncProgress, text: string): void {
	p.log.push({ at: new Date().toISOString(), text });
	if (p.log.length > LOG_LINES) p.log.splice(0, p.log.length - LOG_LINES);
}

const asResult = (p: AdminHelpSyncProgress) => p as unknown as Record<string, unknown>;
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'none');
/** The next step's params: everything the run carries (force, commit, head, since, tries) and what changes. */
const next = (params: SyncParams, step: AdminHelpSyncStep, extra: Partial<SyncParams> = {}): Record<string, unknown> => {
	const { pictures: _pictures, ...carried } = params;
	return { ...carried, step, ...extra };
};
/** A failed run's saved params: its Retry reads the wiki again from the manifest, whatever step it stopped at. */
const FRESH: Record<string, unknown> = { step: 'manifest', force: true };

// ── The job ─────────────────────────────────────────────────────────────────────────────────────

export async function runHelpSyncJob(env: HelpSyncEnv & ErrorReporterEnv, job: AdminJob): Promise<JobOutcome> {
	const bucket = bucketOf(env);
	let params = { step: 'manifest', ...(job.params as Partial<SyncParams>) } as SyncParams;
	const claim = await claimLease(env, job.id);
	// Another run is at work (a Retry on Jobs beside a check's run): this one waits for it, then runs
	if (claim === 'busy') return { later: LEASE_WAIT_SECONDS };
	const pointer = await readJson<AdminHelpPointer>(bucket, keys.current);
	const progress = progressOf(job, pointer?.commit ?? null);
	// A run mid-way holds its own lease; one that had to take it was cancelled and retried, or lost it while it
	// waited: what it read may be stale, so it reads the wiki again
	if (claim === 'taken' && params.step !== 'manifest') {
		note(progress, `This run starts again from the manifest (it was at ${params.step})`);
		params = { step: 'manifest', force: params.force };
	}
	if (params.step === 'manifest') restart(progress);
	mark(progress, params.step, 'running');
	try {
		const outcome = await runStep(env, bucket, job, params, pointer, progress);
		if ('dependencyFailed' in outcome || !('params' in outcome)) await releaseLease(env, job.id);
		return outcome;
	} catch (error) {
		const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_CHARS);
		if (error instanceof HelpRestart) {
			const tries = (params.tries ?? 0) + 1;
			if (tries <= CACHE_WAIT_TRIES) {
				restart(progress);
				note(progress, `${message}; the run starts again from the manifest in a minute (${tries} of ${CACHE_WAIT_TRIES})`);
				return { done: false, params: { step: 'manifest', force: params.force, tries }, result: asResult(progress), delaySeconds: CACHE_WAIT_SECONDS, note: 'Waiting for GitHub to show one build' };
			}
		}
		mark(progress, params.step, 'failed', message);
		note(progress, message);
		const last = job.attempts >= ADMIN_JOB_MAX_ATTEMPTS;
		if (error instanceof HelpCheckFailed || error instanceof HelpRestart || last) {
			// Retrying cannot fix the wiki's content (or the retries are used up): the run ends now, the admin keeps
			// its last good copy, and the saved params make its Retry start again from the manifest
			const why = error instanceof HelpCheckFailed ? 'check' : 'retries';
			flagHelpSyncFailed(env, job, message, why);
			await releaseLease(env, job.id);
			if (why === 'check') logger.warn('[HelpSync] The wiki copy failed its check', { jobId: job.id, commit: params.commit, error: message });
			else logger.error('[HelpSync] Sync failed after retries', { alert: 'admin_job_failed', jobId: job.id, step: params.step, attempts: job.attempts, error: message });
			return { dependencyFailed: message, params: FRESH, result: asResult(progress) };
		}
		// The queue retries this step with the same params (and the lease)
		throw error;
	}
}

function runStep(env: HelpSyncEnv & ErrorReporterEnv, bucket: R2Bucket, job: AdminJob, params: SyncParams, pointer: AdminHelpPointer | null, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	switch (params.step) {
		case 'manifest':
			return stepManifest(env, bucket, params, pointer, progress);
		case 'download':
			return stepDownload(env, bucket, params, progress);
		case 'check':
			return stepCheck(bucket, params, progress);
		case 'pictures':
			return stepPictures(env, bucket, params, progress);
		case 'switch':
			return stepSwitch(env, bucket, job, params, progress);
		default:
			throw new HelpCheckFailed(`unknown step ${String(params.step).slice(0, 40)}`);
	}
}

async function stepManifest(env: HelpSyncEnv & ErrorReporterEnv, bucket: R2Bucket, params: SyncParams, pointer: AdminHelpPointer | null, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const now = Date.now();
	const prevStatus = await readHelpCheckStatus(env);
	const { pin, headRateLimitedUntil } = await readDistHead(env, prevStatus, now);
	await saveHeadRateLimit(bucket, prevStatus, pointer, headRateLimitedUntil, now);
	const body = await readBody(await fetchGithub(distUrl(env, 'manifest.json', pin?.head)), MAX_MANIFEST_BYTES, 'the guide’s manifest');
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder().decode(body));
	} catch {
		throw new HelpCheckFailed('the guide’s manifest is not JSON');
	}
	const problems = checkHelpManifest(raw, APP);
	if (problems.length) throw new HelpCheckFailed(problems.join('; '));
	const manifest = raw as AdminHelpManifest;
	progress.commit = manifest.commit;
	progress.pages = manifest.pages;
	if (!params.force && pointer?.commit === manifest.commit) {
		progress.unchanged = true;
		mark(progress, 'manifest', 'done', `already showing ${short(manifest.commit)}`);
		for (const s of progress.steps) if (s.id !== 'manifest') s.state = 'skipped';
		note(progress, `The wiki is at ${short(manifest.commit)}, which this admin already shows`);
		// Shows what the wiki has: an Errors page item of an earlier run is settled
		resolveNeedsAction(env, undefined, HELP_SYNC_NEEDS_ACTION_KEY);
		return { done: true, result: asResult(progress) };
	}
	await bucket.put(`${keys.copyPrefix}${manifest.commit}/manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
	mark(progress, 'manifest', 'done', `${short(manifest.commit)}, ${manifest.pages} pages`);
	note(progress, `The wiki is at ${short(manifest.commit)} (${manifest.commitDate}${pin ? `, help-dist ${short(pin.head)}` : ''}); this admin shows ${short(pointer?.commit)}`);
	return { done: false, params: next(params, 'download', { commit: manifest.commit, head: pin?.head, since: new Date().toISOString() }), result: asResult(progress), note: null };
}

async function manifestOf(bucket: R2Bucket, commit: string | undefined): Promise<AdminHelpManifest> {
	const m = commit ? await readJson<AdminHelpManifest>(bucket, `${keys.copyPrefix}${commit}/manifest.json`) : null;
	// Removed by a newer run's clean-up meanwhile: start again from the wiki's manifest
	if (!m) throw new HelpRestart(`the manifest of ${short(commit)} is no longer in storage`);
	return m;
}

async function stepDownload(env: HelpSyncEnv, bucket: R2Bucket, params: SyncParams, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const manifest = await manifestOf(bucket, params.commit);
	const sizes: string[] = [];
	for (const locale of ADMIN_HELP_LOCALES) {
		const want = manifest.bundles[locale];
		const key = keys.bundle(manifest.commit, locale);
		const have = await bucket.head(key);
		if (have?.customMetadata?.sha256 === want.sha256) {
			sizes.push(`${locale} ${Math.round(want.bytes / 1024)} KB (already here)`);
			continue;
		}
		const body = await readBody(await fetchGithub(distUrl(env, `bundle.${locale}.json`, params.head)), MAX_BUNDLE_BYTES, `the ${locale} guide`);
		const sha = await sha256Hex(body);
		if (sha !== want.sha256) throw new HelpRestart(`the ${locale} guide does not match the manifest`);
		await bucket.put(key, body, { httpMetadata: { contentType: 'application/json' }, customMetadata: { sha256: sha } });
		sizes.push(`${locale} ${Math.round(body.byteLength / 1024)} KB`);
	}
	mark(progress, 'download', 'done', sizes.join(', '));
	note(progress, `Downloaded the guide: ${sizes.join(', ')}`);
	return { done: false, params: next(params, 'check'), result: asResult(progress), note: null };
}

async function stepCheck(bucket: R2Bucket, params: SyncParams, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const manifest = await manifestOf(bucket, params.commit);
	const [en, ar] = await Promise.all(ADMIN_HELP_LOCALES.map((l) => readJson<unknown>(bucket, keys.bundle(manifest.commit, l))));
	const problems = checkHelpBundles({ en, ar }, manifest);
	if (problems.length) throw new HelpCheckFailed(`the wiki copy at ${short(manifest.commit)} failed its check: ${problems.join('; ')}`);
	const pages = (en as { pages: unknown[] }).pages.length;
	progress.pages = pages;
	mark(progress, 'check', 'done', `${pages} pages in English and Arabic`);
	note(progress, `Checked ${pages} pages in each language and every help id this admin uses`);
	return { done: false, params: next(params, 'pictures', { pictures: 0 }), result: asResult(progress), note: null };
}

async function stepPictures(env: HelpSyncEnv, bucket: R2Bucket, params: SyncParams, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const manifest = await manifestOf(bucket, params.commit);
	const names = Object.keys(manifest.pictures).sort();
	const start = params.pictures ?? 0;
	let copied = 0;
	for (const name of names.slice(start, start + PICTURES_PER_STEP)) {
		const hash = manifest.pictures[name]!;
		const key = keys.picture(hash);
		if (await bucket.head(key)) continue;
		const body = await readBody(await fetchGithub(distUrl(env, `pictures/${name}`, params.head)), MAX_PICTURE_BYTES, `the picture ${name}`);
		if ((await sha256Hex(body)).slice(0, 16) !== hash) throw new HelpRestart(`the picture ${name} does not match the manifest`);
		if (!isWebp(body)) throw new HelpCheckFailed(`the picture ${name} is not a WebP image`);
		await bucket.put(key, body, { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
		copied++;
	}
	const done = Math.min(names.length, start + PICTURES_PER_STEP);
	progress.pictures = { done, total: names.length };
	if (copied) note(progress, `Copied ${copied} new pictures (${done} of ${names.length} looked at)`);
	if (done < names.length) {
		mark(progress, 'pictures', 'running', `${done} of ${names.length}`);
		return { done: false, params: next(params, 'pictures', { pictures: done }), result: asResult(progress), note: null };
	}
	mark(progress, 'pictures', 'done', names.length ? `${names.length} pictures` : 'none yet');
	return { done: false, params: next(params, 'switch'), result: asResult(progress), note: null };
}

async function stepSwitch(env: HelpSyncEnv & ErrorReporterEnv, bucket: R2Bucket, job: AdminJob, params: SyncParams, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const manifest = await manifestOf(bucket, params.commit);
	// current.json only ever names bundles that are in storage as the manifest says
	for (const l of ADMIN_HELP_LOCALES) {
		const have = await bucket.head(keys.bundle(manifest.commit, l));
		if (have?.customMetadata?.sha256 !== manifest.bundles[l].sha256) throw new HelpRestart(`the ${l} guide of ${short(manifest.commit)} is no longer in storage`);
	}
	// The pointer as it is now (another run may have switched since this one read the manifest)
	const live = await bucket.get(keys.current);
	let pointer: AdminHelpPointer | null = null;
	if (live) pointer = (await live.json().catch(() => null)) as AdminHelpPointer | null;
	if (pointer && pointer.jobId !== job.id && params.since && Date.parse(pointer.syncedAt) > Date.parse(params.since)) {
		mark(progress, 'switch', 'skipped', `${short(pointer.commit)} was switched to meanwhile`);
		note(progress, `Another run switched to ${short(pointer.commit)} after this one read the wiki; that copy stays`);
		return { done: true, result: asResult(progress) };
	}
	const nextPointer: AdminHelpPointer = {
		schema: manifest.schema,
		app: manifest.app,
		commit: manifest.commit,
		commitDate: manifest.commitDate,
		syncedAt: new Date().toISOString(),
		jobId: job.id,
		pages: manifest.pages,
		bundles: {
			en: { key: keys.bundle(manifest.commit, 'en'), sha256: manifest.bundles.en.sha256, bytes: manifest.bundles.en.bytes },
			ar: { key: keys.bundle(manifest.commit, 'ar'), sha256: manifest.bundles.ar.sha256, bytes: manifest.bundles.ar.bytes },
		},
		pictures: manifest.pictures,
		// A forced run of the same commit keeps the copy before it as the previous one
		previous: pointer && pointer.commit !== manifest.commit ? { commit: pointer.commit, syncedAt: pointer.syncedAt } : (pointer?.previous ?? null),
	};
	// Still this run's turn: a run that lost its lease (it lapsed in a slow step) never switches
	if ((await claimLease(env, job.id)) === 'busy') throw new HelpRestart('this run lost its turn to another sync run');
	// Written only over the pointer just read (or where there is none yet): one that changed in between starts the run again
	const put = await bucket.put(keys.current, JSON.stringify(nextPointer), { httpMetadata: { contentType: 'application/json' }, onlyIf: live ? { etagMatches: live.etag } : { etagDoesNotMatch: '*' } });
	if (!put) throw new HelpRestart('the copy shown changed while this run switched');
	// The clean-up and the Errors item belong to whichever run holds the lease now
	if (!(await renewLease(env, job.id))) {
		mark(progress, 'switch', 'done', `now showing ${short(manifest.commit)}`);
		note(progress, `This admin now shows ${short(manifest.commit)}; another sync run took over, so it cleans up`);
		return { done: true, result: asResult(progress) };
	}
	const removed = await removeOldCopies(bucket, nextPointer, pointer);
	mark(progress, 'switch', 'done', `now showing ${short(manifest.commit)}`);
	note(progress, `This admin now shows ${short(manifest.commit)}${removed ? `; removed ${removed} old files` : ''}`);
	// A run that works again clears the Errors page item of one that gave up
	resolveNeedsAction(env, undefined, HELP_SYNC_NEEDS_ACTION_KEY);
	logger.info('[HelpSync] Switched', { jobId: job.id, from: pointer?.commit ?? null, to: manifest.commit, pages: manifest.pages });
	return { done: true, result: asResult(progress) };
}

/** Keep the current and the previous copy (and their pictures); delete the rest. */
async function removeOldCopies(bucket: R2Bucket, current: AdminHelpPointer, before: AdminHelpPointer | null): Promise<number> {
	const keepCommits = new Set([current.commit, current.previous?.commit].filter(Boolean) as string[]);
	const keepPictures = new Set(Object.values(current.pictures));
	// The previous copy's pictures: from the pointer being replaced, or the previous copy's stored manifest
	const prevPictures = before && before.commit === current.previous?.commit ? before.pictures : current.previous ? ((await readJson<AdminHelpManifest>(bucket, `${keys.copyPrefix}${current.previous.commit}/manifest.json`))?.pictures ?? null) : {};
	// Unknown (its manifest is gone): keep every picture rather than delete one the previous copy shows
	if (prevPictures === null) return removeKeys(bucket, keys.copyPrefix, (k) => !keepCommits.has(k.slice(keys.copyPrefix.length).split('/')[0] ?? ''));
	for (const h of Object.values(prevPictures)) keepPictures.add(h);
	const copies = await removeKeys(bucket, keys.copyPrefix, (k) => !keepCommits.has(k.slice(keys.copyPrefix.length).split('/')[0] ?? ''));
	const pictures = await removeKeys(bucket, keys.picturePrefix, (k) => !keepPictures.has(k.slice(keys.picturePrefix.length).replace(/\.webp$/, '')));
	return copies + pictures;
}

async function removeKeys(bucket: R2Bucket, prefix: string, drop: (key: string) => boolean): Promise<number> {
	let removed = 0;
	let cursor: string | undefined;
	// A few pages at most: the guide holds a few hundred pictures and two copies
	for (let page = 0; page < 10; page++) {
		const list = await bucket.list({ prefix, cursor, limit: 1000 });
		const gone = list.objects.map((o) => o.key).filter(drop);
		if (gone.length) await bucket.delete(gone);
		removed += gone.length;
		if (!list.truncated) break;
		cursor = list.cursor;
	}
	return removed;
}

// ── Starting a run, the scheduled check, failures ───────────────────────────────────────────────

/** Recent sync runs, newest first. */
export function helpSyncJobs(env: HelpSyncEnv, limit = 10): Promise<AdminJob[]> {
	return listJobs(env, { targetKind: HELP_SYNC_TARGET.kind, targetId: HELP_SYNC_TARGET.id, limit });
}

/**
 * Queue a run unless one is at work (the lease names it). A scheduled run is also not queued within 30 minutes
 * of one that failed on the same wiki commit (its Errors page item has "Sync now"); a new commit is tried at
 * once. "Sync now" (not scheduled) copies the wiki again even when this admin shows its commit.
 */
export async function startHelpSync(env: HelpSyncEnv, actorId: string, options: { scheduled?: boolean; now?: number; commit?: string | null } = {}): Promise<{ job: AdminJob | null; existing: boolean; held?: boolean }> {
	const now = options.now ?? Date.now();
	const holder = await leaseHolder(env, now);
	// A run at work, or a start creating one this moment: that run is the one
	if (holder && atWork(holder, now)) return { job: holder.job, existing: true };
	if (options.scheduled) {
		const [last] = await helpSyncJobs(env, 1);
		const lastCommit = (last?.result as { commit?: string | null } | null)?.commit ?? null;
		if (last?.status === 'failed' && last.finishedAt && now - Date.parse(last.finishedAt) < HELP_SYNC_FAILED_PAUSE_MS && lastCommit === (options.commit ?? null)) return { job: last, existing: true, held: true };
	}
	const id = crypto.randomUUID();
	if ((await claimLease(env, id, now)) === 'busy') {
		// Another start won the lease a moment ago: that run is the one
		return { job: (await leaseHolder(env, now))?.job ?? null, existing: true };
	}
	const params: SyncParams = { step: 'manifest', ...(options.scheduled ? {} : { force: true }) };
	let job: AdminJob;
	try {
		job = await createJob(env, { id, kind: HELP_SYNC_JOB, targetKind: HELP_SYNC_TARGET.kind, targetId: HELP_SYNC_TARGET.id, params: params as unknown as Record<string, unknown>, actorId });
	} catch (error) {
		await releaseLease(env, id);
		throw error;
	}
	// Not queued (the queue refused it): nothing will run, so nothing holds the lease
	if (!ACTIVE.has(job.status)) await releaseLease(env, id);
	return { job, existing: false };
}

/**
 * The scheduled check (every 5 minutes): which commit help-dist is at (GitHub's API, conditional: a 304 costs
 * nothing) and, when that changed, its manifest at that commit. Queues a run when the wiki's commit is not the
 * one this admin shows, or after 3 checks in a row could not read the wiki (the run then retries and is
 * flagged on the Errors page). Writes status.json for Help status. Never throws.
 */
export async function checkHelpWiki(env: HelpSyncEnv & ErrorReporterEnv, now = Date.now(), ctx?: ExecutionContextLike): Promise<AdminHelpCheckStatus | null> {
	if (!env.global_settings || !env.SEARCH_DB) return null;
	const bucket = env.global_settings;
	const [prev, pointer] = await Promise.all([readJson<AdminHelpCheckStatus>(bucket, keys.status), readJson<AdminHelpPointer>(bucket, keys.current)]);
	const at = new Date(now).toISOString();
	let status: AdminHelpCheckStatus;
	let headRateLimitedUntil: number | undefined;
	let rateLimitSaveFailed = false;
	try {
		const head = await readDistHead(env, prev, now);
		const pin = head.pin;
		headRateLimitedUntil = head.headRateLimitedUntil;
		try {
			await saveHeadRateLimit(bucket, prev, pointer, headRateLimitedUntil, now);
		} catch (error) {
			rateLimitSaveFailed = true;
			throw error;
		}
		let commit: string;
		let etag: string | null = null;
		if (pin?.unchanged && prev && isHelpCommit(prev.commit)) commit = prev.commit;
		else {
			const headers: Record<string, string> = {};
			// The branch's manifest, conditional only while the copy shown is the one that ETag was for
			if (!pin && prev?.etag && pointer && prev.commit === pointer.commit) headers['if-none-match'] = prev.etag;
			const res = await fetchGithub(distUrl(env, 'manifest.json', pin?.head), headers);
			if (res.status === 304 && prev && isHelpCommit(prev.commit)) {
				commit = prev.commit;
				etag = prev.etag;
			} else {
				let manifest: unknown;
				try {
					manifest = JSON.parse(new TextDecoder().decode(await readBody(res, MAX_MANIFEST_BYTES, 'the guide’s manifest')));
				} catch (error) {
					throw error instanceof SyntaxError ? new Error('the guide’s manifest is not JSON') : error;
				}
				const found = manifest && typeof manifest === 'object' ? (manifest as { commit?: unknown }).commit : null;
				// Only a full commit SHA reaches status.json and the run
				if (!isHelpCommit(found)) throw new Error('the guide’s manifest names no wiki commit');
				commit = found;
				etag = pin ? null : res.headers.get('etag');
			}
		}
		const base = { checkedAt: at, head: pin?.head ?? null, headEtag: pin?.etag ?? null, etag, commit };
		if (commit === pointer?.commit) {
			status = { ...base, result: 'unchanged', error: null, failures: 0 };
			// The wiki can be read and this admin shows it: an Errors page item of earlier failed checks, or of a run
			// that failed (a Sync now of this same commit), is settled. Sent with the cron's ctx, so it is not cut off.
			const [last] = prev?.result === 'unchanged' ? await helpSyncJobs(env, 1) : [];
			if (prev?.result !== 'unchanged' || last?.status === 'failed') resolveNeedsAction(env, ctx, HELP_SYNC_NEEDS_ACTION_KEY);
		} else {
			const { job, held } = await startHelpSync(env, 'system', { scheduled: true, now, commit });
			status = { ...base, result: held ? 'error' : 'queued', error: held ? `the last sync of ${short(commit)} failed: ${(job?.lastError ?? '').slice(0, 240)}` : null, failures: 0 };
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failures = (prev?.failures ?? 0) + 1;
		status = { checkedAt: at, head: null, headEtag: null, etag: null, result: 'error', commit: pointer?.commit ?? null, error: message.slice(0, 300), failures };
		logger.warn('[HelpSync] Could not check the wiki', { error: message, failures });
		if (!rateLimitSaveFailed && failures >= CHECK_FAILURES_BEFORE_RUN) await startHelpSync(env, 'system', { scheduled: true, now }).catch(() => undefined);
	}
	if (headRateLimitedUntil) status.headRateLimitedUntil = headRateLimitedUntil;
	const saved = await writeHelpCheckStatus(bucket, () => ({ ...status }), now).catch(() => status);
	return saved;
}

/** True on the ticks the help check runs: every tick of a 5-minute cron, every fifth minute of a 1-minute one. */
export function helpCheckDue(cron: string, scheduledTime: number): boolean {
	if (cron !== '* * * * *') return true;
	return new Date(scheduledTime).getUTCMinutes() % 5 === 0;
}

/** index.ts onFailed: a run the queue gave up on (its claim could not be recorded): flag it and free its lease. */
export async function onHelpSyncFailed(env: HelpSyncEnv & ErrorReporterEnv, job: Pick<AdminJob, 'id'>, error: string): Promise<void> {
	flagHelpSyncFailed(env, job, error);
	await releaseLease(env, job.id);
}

/** A run gave up after its retries, or its copy failed the check: flag the admin with "Sync now". */
export function flagHelpSyncFailed(env: HelpSyncEnv & ErrorReporterEnv, job: Pick<AdminJob, 'id'>, error: string, why: 'check' | 'retries' = 'retries'): void {
	reportNeedsAction('api-videos', env, undefined, {
		key: HELP_SYNC_NEEDS_ACTION_KEY,
		source: 'admin-job',
		title: why === 'check' ? 'The admin guide from the wiki failed its check' : 'The admin guide could not be synced from the wiki',
		message: `${error.slice(0, 400)}. The admin keeps showing its last good copy of the guide${why === 'check' ? ' until a wiki pull request fixes it' : ''}.`,
		itemType: 'admin-job',
		itemId: job.id,
		itemUrl: '/help',
		retry: { kind: 'service', service: 'api-videos', path: '/internal/help/sync', body: {} },
		retryLabel: 'Sync now',
		extra: { jobId: job.id },
	});
}
