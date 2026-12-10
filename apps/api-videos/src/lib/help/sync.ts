/**
 * Help sync (wiki AUN-ADMIN-HELP, AH-22; owner decisions AH-D3 and AH-D4, 2026-12-09).
 *
 * The admin guide is written only in the wiki (AlUmmahNowWiki help/<app>/{en,ar}). On every merge to its
 * main branch the wiki builds help-dist and publishes it to its public `help-dist` branch. This job copies
 * it into this environment's global_settings bucket, where admin-api serves it to admin-web: a merged wiki
 * change shows on QA, stage and production within 15 minutes, with no release.
 *
 *   checkHelpWiki  every 5 minutes (the api-videos live-sweep cron): one conditional GET of the manifest;
 *                  queues a sync when the wiki's commit is not the one this admin shows
 *   help.sync      the admin job, one queue delivery per step:
 *                    manifest  read and check the manifest; stop when this admin already shows its commit
 *                    download  both language bundles, each checked against the manifest's SHA-256
 *                    check     the format, the same pages in both languages, every help id the admin uses
 *                    pictures  copy the pictures this admin does not have yet (20 per delivery)
 *                    switch    point current.json at the new copy; keep the previous copy, delete older ones
 *
 * A failed check stops the run at once (retrying cannot fix the wiki's content) and the admin keeps showing
 * the last good copy. A wiki that cannot be read is retried by the queue, then flagged on the Errors page
 * with "Sync now". The wiki is public: nothing here sends a token.
 */
import {
	ADMIN_HELP_DIST_URL,
	ADMIN_HELP_LOCALES,
	adminHelpDistUrl,
	adminHelpKeys,
	checkHelpBundles,
	checkHelpManifest,
	emptyHelpSyncProgress,
	reportNeedsAction,
	resolveNeedsAction,
	type AdminHelpApp,
	type AdminJob,
	type ErrorReporterEnv,
	type AdminHelpCheckStatus,
	type AdminHelpManifest,
	type AdminHelpPointer,
	type AdminHelpStepState,
	type AdminHelpSyncProgress,
	type AdminHelpSyncStep,
} from '@al-ummah/shared-types';
import { createJob, listJobs, type JobEnv, type JobOutcome } from '../admin/jobs';
import { logger } from '../logger';

export interface HelpSyncEnv extends JobEnv {
	global_settings?: R2Bucket;
	/** Where help-dist is read from; unset: the wiki's public help-dist branch. The local stack and tests set it. */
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
/**
 * raw.githubusercontent.com caches each file for up to 5 minutes, so a manifest and a bundle read a moment
 * apart can come from two builds. The run then starts again from the manifest a minute later, up to 10 times.
 */
const CACHE_WAIT_SECONDS = 60;
const CACHE_WAIT_TRIES = 10;
/** The scheduled check does not queue a run again within this long of one that failed. */
export const HELP_SYNC_FAILED_PAUSE_MS = 30 * 60_000;
/** Scheduled checks in a row that could not read the wiki before a run is queued (so the failure is flagged). */
const CHECK_FAILURES_BEFORE_RUN = 3;
const LOG_LINES = 40;

interface SyncParams {
	step: AdminHelpSyncStep;
	/** "Sync now": copy the wiki again even when this admin shows its commit */
	force?: boolean;
	commit?: string;
	/** Runs restarted because GitHub's cache was mid-change */
	tries?: number;
	/** Pictures handled so far */
	pictures?: number;
}

/** A copy that cannot be used: the run stops without retries. */
class HelpCheckFailed extends Error {}
/** GitHub's cache served files from two builds: start again from the manifest shortly. */
class HelpCacheMismatch extends Error {}

const distBase = (env: HelpSyncEnv) => env.HELP_DIST_URL || ADMIN_HELP_DIST_URL;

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

/** A help-dist file, never from Cloudflare's cache (GitHub's own cache is the 5 minutes the schedule allows for). */
function fetchDist(env: HelpSyncEnv, file: string, headers: Record<string, string> = {}): Promise<Response> {
	return fetch(adminHelpDistUrl(APP, file, distBase(env)), { headers, cf: { cacheTtl: -1 } } as RequestInit);
}

async function readBody(res: Response, max: number, what: string): Promise<ArrayBuffer> {
	if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${what}`);
	const declared = Number(res.headers.get('content-length') ?? 0);
	if (declared > max) throw new HelpCheckFailed(`${what} is ${declared} bytes, more than the ${max} this admin reads`);
	const body = await res.arrayBuffer();
	if (body.byteLength > max) throw new HelpCheckFailed(`${what} is ${body.byteLength} bytes, more than the ${max} this admin reads`);
	return body;
}

async function sha256Hex(data: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', data);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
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

function note(p: AdminHelpSyncProgress, text: string): void {
	p.log.push({ at: new Date().toISOString(), text });
	if (p.log.length > LOG_LINES) p.log.splice(0, p.log.length - LOG_LINES);
}

const asResult = (p: AdminHelpSyncProgress) => p as unknown as Record<string, unknown>;
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'none');

// ── The job ─────────────────────────────────────────────────────────────────────────────────────

export async function runHelpSyncJob(env: HelpSyncEnv & ErrorReporterEnv, job: AdminJob): Promise<JobOutcome> {
	const bucket = bucketOf(env);
	const params = { step: 'manifest', ...(job.params as Partial<SyncParams>) } as SyncParams;
	const pointer = await readJson<AdminHelpPointer>(bucket, keys.current);
	const progress = progressOf(job, pointer?.commit ?? null);
	mark(progress, params.step, 'running');
	try {
		switch (params.step) {
			case 'manifest':
				return await stepManifest(env, bucket, params, pointer, progress);
			case 'download':
				return await stepDownload(env, bucket, params, progress);
			case 'check':
				return await stepCheck(bucket, params, progress);
			case 'pictures':
				return await stepPictures(env, bucket, params, progress);
			case 'switch':
				return await stepSwitch(env, bucket, job, params, pointer, progress);
			default:
				throw new HelpCheckFailed(`unknown step ${String(params.step)}`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof HelpCacheMismatch) {
			const tries = (params.tries ?? 0) + 1;
			if (tries <= CACHE_WAIT_TRIES) {
				mark(progress, params.step, 'pending', message);
				note(progress, `${message}; GitHub's cache is still changing, so the run starts again in a minute`);
				return { done: false, params: { step: 'manifest', force: params.force, tries }, result: asResult(progress), delaySeconds: CACHE_WAIT_SECONDS, note: 'Waiting for GitHub’s cache to show one build' };
			}
		}
		mark(progress, params.step, 'failed', message);
		note(progress, message);
		if (error instanceof HelpCheckFailed || error instanceof HelpCacheMismatch) {
			// Retrying cannot fix the wiki's content: the run ends now, the admin keeps its last good copy
			flagHelpSyncFailed(env, job, message, 'check');
			logger.warn('[HelpSync] The wiki copy failed its check', { jobId: job.id, commit: params.commit, error: message });
			return { dependencyFailed: message, params: params as unknown as Record<string, unknown>, result: asResult(progress) };
		}
		throw error;
	}
}

async function stepManifest(env: HelpSyncEnv, bucket: R2Bucket, params: SyncParams, pointer: AdminHelpPointer | null, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const body = await readBody(await fetchDist(env, 'manifest.json'), MAX_MANIFEST_BYTES, 'the guide’s manifest');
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
		return { done: true, result: asResult(progress) };
	}
	await bucket.put(`${keys.copyPrefix}${manifest.commit}/manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
	mark(progress, 'manifest', 'done', `${short(manifest.commit)}, ${manifest.pages} pages`);
	note(progress, `The wiki is at ${short(manifest.commit)} (${manifest.commitDate}); this admin shows ${short(pointer?.commit)}`);
	return { done: false, params: { step: 'download', force: params.force, commit: manifest.commit, tries: params.tries }, result: asResult(progress), note: null };
}

async function manifestOf(bucket: R2Bucket, commit: string | undefined): Promise<AdminHelpManifest> {
	const m = commit ? await readJson<AdminHelpManifest>(bucket, `${keys.copyPrefix}${commit}/manifest.json`) : null;
	// Removed by a newer run's clean-up meanwhile: start again from the wiki's manifest
	if (!m) throw new HelpCacheMismatch(`the manifest of ${short(commit)} is no longer in storage`);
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
		const body = await readBody(await fetchDist(env, want.file), MAX_BUNDLE_BYTES, `the ${locale} guide`);
		const sha = await sha256Hex(body);
		if (sha !== want.sha256) throw new HelpCacheMismatch(`the ${locale} guide does not match the manifest`);
		await bucket.put(key, body, { httpMetadata: { contentType: 'application/json' }, customMetadata: { sha256: sha } });
		sizes.push(`${locale} ${Math.round(body.byteLength / 1024)} KB`);
	}
	mark(progress, 'download', 'done', sizes.join(', '));
	note(progress, `Downloaded the guide: ${sizes.join(', ')}`);
	return { done: false, params: { step: 'check', force: params.force, commit: manifest.commit }, result: asResult(progress), note: null };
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
	return { done: false, params: { step: 'pictures', force: params.force, commit: manifest.commit, pictures: 0 }, result: asResult(progress), note: null };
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
		const body = await readBody(await fetchDist(env, `pictures/${name}`), MAX_PICTURE_BYTES, `the picture ${name}`);
		if ((await sha256Hex(body)).slice(0, 16) !== hash) throw new HelpCacheMismatch(`the picture ${name} does not match the manifest`);
		await bucket.put(key, body, { httpMetadata: { contentType: 'image/webp', cacheControl: 'public, max-age=31536000, immutable' } });
		copied++;
	}
	const done = Math.min(names.length, start + PICTURES_PER_STEP);
	progress.pictures = { done, total: names.length };
	if (copied) note(progress, `Copied ${copied} new pictures (${done} of ${names.length} looked at)`);
	if (done < names.length) {
		mark(progress, 'pictures', 'running', `${done} of ${names.length}`);
		return { done: false, params: { step: 'pictures', force: params.force, commit: manifest.commit, pictures: done }, result: asResult(progress), note: null };
	}
	mark(progress, 'pictures', 'done', names.length ? `${names.length} pictures` : 'none yet');
	return { done: false, params: { step: 'switch', force: params.force, commit: manifest.commit }, result: asResult(progress), note: null };
}

async function stepSwitch(env: HelpSyncEnv & ErrorReporterEnv, bucket: R2Bucket, job: AdminJob, params: SyncParams, pointer: AdminHelpPointer | null, progress: AdminHelpSyncProgress): Promise<JobOutcome> {
	const manifest = await manifestOf(bucket, params.commit);
	const next: AdminHelpPointer = {
		schema: manifest.schema,
		app: manifest.app,
		commit: manifest.commit,
		commitDate: manifest.commitDate,
		builtAt: manifest.builtAt,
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
	await bucket.put(keys.current, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' } });
	const removed = await removeOldCopies(bucket, next, pointer);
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

const ACTIVE = new Set(['queued', 'running', 'retrying']);

/**
 * Queue a run unless one is queued or running. A scheduled run is also not queued within 30 minutes of one
 * that failed (its Errors page item has "Sync now"). "Sync now" (not scheduled) copies the wiki again even
 * when this admin shows its commit.
 */
export async function startHelpSync(env: HelpSyncEnv, actorId: string, options: { scheduled?: boolean; now?: number } = {}): Promise<{ job: AdminJob | null; existing: boolean }> {
	const jobs = await helpSyncJobs(env, 5);
	const active = jobs.find((j) => ACTIVE.has(j.status));
	if (active) return { job: active, existing: true };
	if (options.scheduled) {
		const now = options.now ?? Date.now();
		const last = jobs[0];
		if (last?.status === 'failed' && last.finishedAt && now - Date.parse(last.finishedAt) < HELP_SYNC_FAILED_PAUSE_MS) return { job: last, existing: true };
	}
	const params: SyncParams = { step: 'manifest', ...(options.scheduled ? {} : { force: true }) };
	const job = await createJob(env, { kind: HELP_SYNC_JOB, targetKind: HELP_SYNC_TARGET.kind, targetId: HELP_SYNC_TARGET.id, params: params as unknown as Record<string, unknown>, actorId });
	return { job, existing: false };
}

/**
 * The scheduled check (every 5 minutes): one conditional GET of the manifest. Queues a run when the wiki's
 * commit is not the one this admin shows, or after 3 checks in a row could not read the wiki (the run then
 * retries and is flagged on the Errors page). Writes status.json for Help status. Never throws.
 */
export async function checkHelpWiki(env: HelpSyncEnv, now = Date.now()): Promise<AdminHelpCheckStatus | null> {
	if (!env.global_settings || !env.SEARCH_DB) return null;
	const bucket = env.global_settings;
	const [prev, pointer] = await Promise.all([readJson<AdminHelpCheckStatus>(bucket, keys.status), readJson<AdminHelpPointer>(bucket, keys.current)]);
	const at = new Date(now).toISOString();
	let status: AdminHelpCheckStatus;
	try {
		const headers: Record<string, string> = {};
		// Only while the copy shown is the one that ETag was for
		if (prev?.etag && pointer && prev.commit === pointer.commit) headers['if-none-match'] = prev.etag;
		const res = await fetchDist(env, 'manifest.json', headers);
		if (res.status === 304) {
			status = { checkedAt: at, etag: prev!.etag, result: 'unchanged', commit: pointer!.commit, error: null, failures: 0 };
		} else {
			const body = await readBody(res, MAX_MANIFEST_BYTES, 'the guide’s manifest');
			const manifest = JSON.parse(new TextDecoder().decode(body)) as Partial<AdminHelpManifest>;
			const commit = typeof manifest.commit === 'string' ? manifest.commit : null;
			const etag = res.headers.get('etag');
			if (commit && commit === pointer?.commit) {
				status = { checkedAt: at, etag, result: 'unchanged', commit, error: null, failures: 0 };
			} else {
				const { job } = await startHelpSync(env, 'system', { scheduled: true, now });
				// A run that failed within 30 minutes holds the next one back (its Errors page item has "Sync now")
				const held = job?.status === 'failed';
				status = { checkedAt: at, etag, result: held ? 'error' : 'queued', commit, error: held ? `the last sync failed: ${(job.lastError ?? '').slice(0, 240)}` : null, failures: 0 };
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failures = (prev?.failures ?? 0) + 1;
		status = { checkedAt: at, etag: null, result: 'error', commit: pointer?.commit ?? null, error: message.slice(0, 300), failures };
		logger.warn('[HelpSync] Could not check the wiki', { error: message, failures });
		if (failures >= CHECK_FAILURES_BEFORE_RUN) await startHelpSync(env, 'system', { scheduled: true, now }).catch(() => undefined);
	}
	await bucket.put(keys.status, JSON.stringify(status), { httpMetadata: { contentType: 'application/json' } }).catch(() => undefined);
	return status;
}

/** True on the ticks the help check runs: every tick of a 5-minute cron, every fifth minute of a 1-minute one. */
export function helpCheckDue(cron: string, scheduledTime: number): boolean {
	if (cron !== '* * * * *') return true;
	return new Date(scheduledTime).getUTCMinutes() % 5 === 0;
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
