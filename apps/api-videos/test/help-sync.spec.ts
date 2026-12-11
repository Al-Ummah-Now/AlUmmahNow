/**
 * Help sync (wiki AUN-ADMIN-HELP AH-22): the admin guide copied from the wiki's help-dist into
 * global_settings, through the real admin-jobs consumer (node:sqlite admin_jobs) with GitHub mocked.
 * Covers the five steps, the scheduled check, a copy that fails its check, GitHub's cache serving two
 * builds, the clean-up of old copies, the Errors page items (opened and closed, as posted to the ingest URL),
 * retries and the run that gives up, the pause after a failure, size caps, one run at a time, and reading
 * GitHub pinned to the help-dist commit.
 */
import { deliverScheduledJobs } from './helpers';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { ADMIN_HELP_DIST_HEAD_URL, ADMIN_HELP_USED_IDS, adminHelpDistUrl, adminHelpDistUrlAt, adminHelpKeys, type AdminJob, type AdminHelpCheckStatus, type AdminHelpPointer, type AdminHelpSyncProgress } from '@al-ummah/shared-types';
import { getJob, type JobMessage } from '../src/lib/admin/jobs';
import { cancelJob, createJob, retryJob } from '../src/lib/admin/jobs';
import { HELP_SYNC_FAILED_PAUSE_MS, HELP_SYNC_JOB, HELP_SYNC_LEASE_KEY, HELP_SYNC_TARGET, checkHelpWiki, helpCheckDue, onHelpSyncFailed, runHelpSyncJob, startHelpSync } from '../src/lib/help/sync';
import { logger } from '../src/lib/logger';
import { SqliteD1 } from './search-sqlite-d1';

const DIST = 'https://help-dist.test/dist';
const INGEST = 'https://admin.api.qa.example/internal/errors';
/** What the job posted to the Errors ingest URL: needs-action items opened, keys resolved */
let ingest: { events?: { action?: { key?: string; title?: string; retry?: { path?: string } } }[]; resolved?: { key: string }[] }[] = [];
const keys = adminHelpKeys('videos-admin');
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	ingest = [];
});
/** The Errors ingest posts are sent without waiting: let them land. */
const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const opened = () => ingest.flatMap((b) => b.events ?? []).filter((e) => e.action?.key === 'help-sync');
const closed = () => ingest.flatMap((b) => b.resolved ?? []).filter((r) => r.key === 'help-sync');
/** Records an Errors ingest post; true when `url` was one. */
async function recordIngest(url: string, init?: RequestInit): Promise<boolean> {
	if (url !== INGEST) return false;
	ingest.push(JSON.parse(String(init?.body)));
	return true;
}

/** An R2 bucket in memory that keeps bytes, metadata and lists like R2. */
class Bucket {
	objects = new Map<string, { body: Uint8Array; etag: string; customMetadata?: Record<string, string> }>();
	private writes = 0;
	async get(key: string) {
		const o = this.objects.get(key);
		if (!o) return null;
		return { key, etag: o.etag, customMetadata: o.customMetadata, json: async () => JSON.parse(new TextDecoder().decode(o.body)), text: async () => new TextDecoder().decode(o.body), arrayBuffer: async () => o.body.buffer };
	}
	async head(key: string) {
		const o = this.objects.get(key);
		return o ? { key, etag: o.etag, customMetadata: o.customMetadata } : null;
	}
	/** R2's conditional put: null when `onlyIf` does not hold */
	async put(key: string, value: string | ArrayBuffer, opts?: { customMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
		const have = this.objects.get(key);
		if (opts?.onlyIf?.etagMatches !== undefined && have?.etag !== opts.onlyIf.etagMatches) return null;
		if (opts?.onlyIf?.etagDoesNotMatch === '*' && have) return null;
		const body = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
		this.objects.set(key, { body, etag: `e${++this.writes}`, customMetadata: opts?.customMetadata });
		return { key };
	}
	async delete(keys: string | string[]) {
		for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
	}
	async list(opts: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const all = [...this.objects.keys()].filter((k) => k.startsWith(opts.prefix ?? '')).sort();
		const start = opts.cursor ? Number(opts.cursor) : 0;
		const limit = opts.limit ?? 1000;
		const page = all.slice(start, start + limit);
		const truncated = start + limit < all.length;
		return { objects: page.map((key) => ({ key })), truncated, cursor: truncated ? String(start + limit) : undefined };
	}
	json(key: string) {
		const o = this.objects.get(key);
		return o ? JSON.parse(new TextDecoder().decode(o.body)) : null;
	}
}

const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

/** A help-dist build like the wiki's scripts/help/build.mjs makes. */
/** A tiny file with WebP's RIFF … WEBP header */
const webp = (text: string) => new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBP'), ...new TextEncoder().encode(text)]);

function build(commit: string, opts: { pictures?: number; dropId?: string; arExtraPage?: boolean; notWebp?: boolean; badPages?: number } = {}) {
	const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
	const page = (locale: string, id = 'platform.settings') => ({
		id,
		kind: 'page',
		area: 'site',
		title: locale === 'en' ? 'Platform settings' : 'إعدادات المنصة',
		short: null,
		summary: locale === 'en' ? 'Site-wide settings.' : 'إعدادات الموقع كله.',
		route: '/platform-settings',
		roles: ['admin', 'super_admin'],
		feature: null,
		job: null,
		parent: null,
		order: 4,
		aliases: [],
		badges: [],
		see_also: [],
		backlinks: [],
		path: `help/videos-admin/${locale}/platform-settings.md`,
		updated: { sha: commit, date: '2026-12-09', pr: 393 },
		headings: [],
		tips: Object.fromEntries(used.filter((u) => u !== opts.dropId).map((u) => [u, { anchor: u.split('.').pop(), kind: 'setting', text: 'A tip.', caution: null }])),
		references: [],
		screenshots: [],
		body: [{ t: 'p', c: ['Text.'] }],
	});
	const bundle = (locale: 'en' | 'ar') => ({
		schema: 1,
		app: 'videos-admin',
		locale,
		commit,
		areas: [{ id: 'site', order: 7, icon: 'settings', title: 'Site', summary: 'Site', routes: ['/platform-settings'] }],
		providers: {},
		roles: { admin: 'Admins', super_admin: 'Super admins' },
		pages: [
			page(locale),
			...(locale === 'ar' && opts.arExtraPage ? [page(locale, 'costs.overview')] : []),
			// Pages with long ids and an unknown kind: a check failure whose problems add up to a long message
			...Array.from({ length: opts.badPages ?? 0 }, (_, i) => ({ ...page(locale, `${'x'.repeat(190)}.${i}`), kind: 'tour' })),
		],
	});
	const files = new Map<string, Uint8Array>();
	const bundles: Record<string, { file: string; sha256: string; bytes: number }> = {};
	for (const l of ['en', 'ar'] as const) {
		const text = new TextEncoder().encode(JSON.stringify(bundle(l)));
		files.set(`bundle.${l}.json`, text);
		bundles[l] = { file: `bundle.${l}.json`, sha256: sha(text), bytes: text.byteLength };
	}
	const pictures: Record<string, string> = {};
	for (let i = 0; i < (opts.pictures ?? 0); i++) {
		const name = `shot-${i}.en.desktop.dark.webp`;
		const body = opts.notWebp ? new TextEncoder().encode(`<svg onload=x> ${commit} ${i}`) : webp(`${commit} ${i}`);
		files.set(`pictures/${name}`, body);
		pictures[name] = sha(body).slice(0, 16);
	}
	const manifest = { schema: 1, app: 'videos-admin', commit, commitDate: '2026-12-09T10:00:00Z', repo: 'Al-Ummah-Now/AlUmmahNowWiki', pages: 1, bundles, pictures, ids: ['platform.settings', ...used] };
	files.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
	return { files, manifest };
}

/**
 * The file a request asks for under `base` (a URL ending in /), or null: the URL is parsed and its origin
 * and path compared exactly, never as a substring.
 */
function fileUnder(url: string, base: string): string | null {
	const u = new URL(url);
	const b = new URL(base);
	if (u.protocol !== b.protocol || u.hostname !== b.hostname || u.port !== b.port || !u.pathname.startsWith(b.pathname) || u.search || u.hash) return null;
	return u.pathname.slice(b.pathname.length) || null;
}

/** GitHub's raw host serving one build (or, per file, another), with ETags. */
function serve(current: () => Map<string, Uint8Array>, calls: string[] = []) {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (await recordIngest(url, init)) return new Response(null, { status: 202 });
		calls.push(url);
		const file = fileUnder(url, `${DIST}/videos-admin/`);
		if (!file) return new Response(null, { status: 404 });
		const body = current().get(file);
		if (!body) return new Response('not found', { status: 404 });
		const etag = `"${sha(body).slice(0, 12)}"`;
		const ifNone = new Headers(init?.headers).get('if-none-match');
		if (ifNone === etag) return new Response(null, { status: 304, headers: { etag } });
		return new Response(body, { status: 200, headers: { etag, 'content-length': String(body.byteLength) } });
	}) as typeof fetch;
	return calls;
}

function setup() {
	const sql = new SqliteD1();
	const queue: { body: unknown; delaySeconds?: number }[] = [];
	const bucket = new Bucket();
	const env = {
		SEARCH_DB: sql,
		ADMIN_JOBS_QUEUE: { async send(body: unknown, o?: { delaySeconds?: number }) { queue.push({ body, delaySeconds: o?.delaySeconds }); } },
		global_settings: bucket,
		HELP_DIST_URL: DIST,
		ERRORS_INGEST_URL: INGEST,
		INTERNAL_API_KEY: 'test-key',
		ENVIRONMENT: 'qa',
	};
	return { sql, queue, bucket, env };
}

/** Deliver queued messages the way the queue does, until the queue is empty (or `max` deliveries). */
async function drain(env: object, queue: { body: unknown; delaySeconds?: number }[], max = 30) {
	let n = 0;
	const delays: number[] = [];
	while (queue.length && n++ < max) {
		const { body, delaySeconds } = queue.shift()!;
		if (delaySeconds) delays.push(delaySeconds);
		let attempts = 1;
		for (;;) {
			let retried = false;
			const msg: JobMessage = { body, attempts, ack() {}, retry() { retried = true; } };
			// onFailed as index.ts wires it: the help sync flags its own Errors item
			await deliverScheduledJobs({ messages: [msg] }, env as never, { 'help.sync': (e, j) => runHelpSyncJob(e as never, j) }, async (job, error) => {
				if (job.kind === HELP_SYNC_JOB) await onHelpSyncFailed(env as never, job, error);
			});
			if (!retried || attempts > 5) break;
			attempts++;
		}
	}
	return delays;
}

/** The lease row as the test database has it */
const leaseOf = (sql: { db: { prepare(q: string): { get(...a: unknown[]): unknown } } }) => sql.db.prepare('SELECT value, updated_at FROM search_meta WHERE key = ?').get(HELP_SYNC_LEASE_KEY) as { value: string; updated_at: number } | undefined;
const setLease = (sql: { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }, value: string, at = Date.now()) =>
	sql.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(HELP_SYNC_LEASE_KEY, value, at);

const only = async (env: object): Promise<AdminJob> => {
	const { job } = await startHelpSync(env as never, 'admin-1');
	return job!;
};

describe('help sync', () => {
	it('copies a new wiki build in five steps and switches to it', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40), { pictures: 23 });
		serve(() => a.files);
		const job = await only(env);
		await drain(env, queue);
		const done = (await getJob(env as never, job.id))!;
		assert.equal(done.status, 'succeeded', String(done.lastError));
		const progress = done.result as unknown as AdminHelpSyncProgress;
		assert.deepEqual(progress.steps.map((s) => s.state), ['done', 'done', 'done', 'done', 'done']);
		assert.deepEqual(progress.pictures, { done: 23, total: 23 });
		assert.ok(progress.log.some((l) => /now shows aaaaaaa/.test(l.text)));
		const pointer = bucket.json(keys.current) as AdminHelpPointer;
		assert.equal(pointer.commit, a.manifest.commit);
		assert.equal(pointer.jobId, job.id);
		assert.equal(pointer.previous, null);
		assert.equal(bucket.json(pointer.bundles.ar.key).locale, 'ar');
		for (const h of Object.values(a.manifest.pictures)) assert.ok(bucket.objects.has(keys.picture(h)));
	});

	it('ends after the manifest when the admin already shows that commit, unless asked to sync now', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		serve(() => a.files);
		await only(env);
		await drain(env, queue);
		const first = bucket.json(keys.current) as AdminHelpPointer;

		const { job: scheduled } = await startHelpSync(env as never, 'system', { scheduled: true });
		await drain(env, queue);
		const quiet = (await getJob(env as never, scheduled!.id))!;
		assert.equal(quiet.status, 'succeeded');
		assert.equal((quiet.result as unknown as AdminHelpSyncProgress).unchanged, true);
		assert.deepEqual((quiet.result as unknown as AdminHelpSyncProgress).steps.map((s) => s.state), ['done', 'skipped', 'skipped', 'skipped', 'skipped']);
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).syncedAt, first.syncedAt);

		// "Sync now" copies it again
		const now = await only(env);
		await drain(env, queue);
		assert.equal((await getJob(env as never, now.id))!.status, 'succeeded');
		assert.notEqual((bucket.json(keys.current) as AdminHelpPointer).jobId, first.jobId);
	});

	it('keeps the last good copy when a new build lacks a help id the admin uses, and stops without retries', async () => {
		const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
		assert.ok(used.length, 'the admin uses help ids');
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		let live = a.files;
		serve(() => live);
		await only(env);
		await drain(env, queue);
		live = build('b'.repeat(40), { dropId: used[0] }).files;
		const job = await only(env);
		await drain(env, queue);
		const failed = (await getJob(env as never, job.id))!;
		assert.equal(failed.status, 'failed');
		assert.equal(failed.attempts, 1, 'no retries: the wiki has to be fixed');
		assert.ok(String(failed.lastError).includes(`missing from the wiki: ${used[0]}`), String(failed.lastError));
		const progress = failed.result as unknown as AdminHelpSyncProgress;
		assert.equal(progress.steps.find((s) => s.id === 'check')!.state, 'failed');
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, a.manifest.commit);
	});

	it('refuses a build whose languages have different pages', async () => {
		const { queue, env } = setup();
		serve(() => build('c'.repeat(40), { arExtraPage: true }).files);
		const job = await only(env);
		await drain(env, queue);
		const failed = (await getJob(env as never, job.id))!;
		assert.equal(failed.status, 'failed');
		assert.match(String(failed.lastError), /only in Arabic: costs\.overview/);
	});

	it('starts again from the manifest when GitHub’s cache serves a bundle from another build', async () => {
		const { queue, bucket, env } = setup();
		const old = build('a'.repeat(40));
		const next = build('b'.repeat(40));
		// The first bundle read gets the old build's file under the new manifest
		let stale = true;
		serve(() => {
			const files = new Map(next.files);
			if (stale) files.set('bundle.en.json', old.files.get('bundle.en.json')!);
			return files;
		});
		const job = await only(env);
		// Deliver the manifest and the download step; the download sees the stale bundle
		await drain(env, queue, 1);
		const afterManifest = (await getJob(env as never, job.id))!;
		assert.equal(afterManifest.params.step, 'download');
		const pending = queue.shift()!;
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		await drain(env, [pending], 1);
		assert.equal(waits[0]?.delaySeconds, 60);
		const waiting = (await getJob(env as never, job.id))!;
		assert.equal(waiting.params.step, 'manifest');
		assert.equal(waiting.params.tries, 1);
		// Starting again: every step is to do again
		assert.deepEqual((waiting.result as unknown as AdminHelpSyncProgress).steps.map((st) => st.state), ['pending', 'pending', 'pending', 'pending', 'pending']);
		stale = false;
		// The count goes with the run through every step
		const resumed = waits.splice(0);
		await drain(env, resumed, 1);
		const download = (await getJob(env as never, job.id))!;
		assert.equal(download.params.step, 'download');
		assert.equal(download.params.tries, 1);
		await drain(env, waits, 1);
		assert.equal((await getJob(env as never, job.id))!.params.tries, 1, 'check');
		await drain(env, waits);
		assert.equal((await getJob(env as never, job.id))!.status, 'succeeded');
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, next.manifest.commit);
	});

	it('keeps the current and previous copies and their pictures, and deletes older ones', async () => {
		const { queue, bucket, env } = setup();
		let live = build('a'.repeat(40), { pictures: 2 }).files;
		serve(() => live);
		const builds = ['a', 'b', 'c'].map((ch) => build(ch.repeat(40), { pictures: 2 }));
		for (const b of builds) {
			live = b.files;
			await only(env);
			await drain(env, queue);
		}
		const pointer = bucket.json(keys.current) as AdminHelpPointer;
		assert.equal(pointer.commit, 'c'.repeat(40));
		assert.equal(pointer.previous?.commit, 'b'.repeat(40));
		const folders = new Set([...bucket.objects.keys()].filter((k) => k.startsWith(keys.copyPrefix)).map((k) => k.slice(keys.copyPrefix.length).split('/')[0]));
		assert.deepEqual([...folders].sort(), ['b'.repeat(40), 'c'.repeat(40)]);
		const kept = [...bucket.objects.keys()].filter((k) => k.startsWith(keys.picturePrefix)).length;
		assert.equal(kept, 4, 'two pictures each of the current and previous copies');
		for (const h of Object.values(builds[0]!.manifest.pictures)) assert.ok(!bucket.objects.has(keys.picture(h)));
	});

	it('the scheduled check queues a run only when the wiki changed, and answers 304s cheaply', async () => {
		const { queue, bucket, env, sql } = setup();
		let live = build('a'.repeat(40)).files;
		const calls = serve(() => live);
		const t = Date.parse('2026-12-09T10:00:00Z');
		const first = (await checkHelpWiki(env as never, t))!;
		assert.equal(first.result, 'queued');
		await drain(env, queue);
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, 'a'.repeat(40));

		// The same build: a conditional GET answered 304
		assert.equal((await checkHelpWiki(env as never, t + 300_000))!.result, 'unchanged');
		calls.length = 0;
		const third = (await checkHelpWiki(env as never, t + 600_000))!;
		assert.equal(third.result, 'unchanged');
		assert.equal(calls.length, 1);
		assert.equal(queue.length, 0);

		live = build('b'.repeat(40)).files;
		assert.equal((await checkHelpWiki(env as never, t + 900_000))!.result, 'queued');
		assert.equal(queue.length, 1);
		// While that run is queued, a check does not queue another
		assert.equal((await checkHelpWiki(env as never, t + 1_200_000))!.result, 'queued');
		assert.equal(queue.length, 1);
		const rows = sql.db.prepare('SELECT COUNT(*) AS n FROM admin_jobs WHERE target_kind = ? AND target_id = ?').get(HELP_SYNC_TARGET.kind, HELP_SYNC_TARGET.id) as { n: number };
		assert.equal(rows.n, 2);
	});

	it('the scheduled check records a wiki it cannot read, and queues a run (to be flagged) after 3 failures', async () => {
		const { queue, bucket, env } = setup();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => ((await recordIngest(String(input), init)) ? new Response(null, { status: 202 }) : new Response('down', { status: 503 }))) as typeof fetch;
		const t = Date.parse('2026-12-09T10:00:00Z');
		for (let i = 1; i <= 2; i++) {
			const s = (await checkHelpWiki(env as never, t + i * 300_000))!;
			assert.equal(s.result, 'error');
			assert.equal(s.failures, i);
			assert.match(String(s.error), /GitHub answered 503/);
		}
		assert.equal(queue.length, 0);
		await checkHelpWiki(env as never, t + 900_000);
		assert.equal(queue.length, 1);
		assert.equal((bucket.json(keys.status) as AdminHelpCheckStatus).failures, 3);
	});

	it('opens one Errors item with Sync now when the copy fails its check, and closes it when a run works again', async () => {
		const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
		const { queue, bucket, env } = setup();
		let live = build('b'.repeat(40), { dropId: used[0] }).files;
		serve(() => live);
		const failed = await only(env);
		await drain(env, queue);
		await settle();
		assert.equal((await getJob(env as never, failed.id))!.status, 'failed');
		assert.equal(opened().length, 1);
		assert.equal(opened()[0]!.action!.title, 'The admin guide from the wiki failed its check');
		assert.equal(opened()[0]!.action!.retry!.path, '/internal/help/sync');
		assert.deepEqual((await getJob(env as never, failed.id))!.params, { step: 'manifest', force: true }, 'Retry reads the wiki again');
		assert.equal(closed().length, 0);

		live = build('c'.repeat(40)).files;
		await only(env);
		await drain(env, queue);
		await settle();
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, 'c'.repeat(40));
		assert.equal(closed().length, 1, 'the run that switched closed the item');
	});

	it('closes the Errors item when a run or a check finds the admin already shows the wiki', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		serve(() => a.files);
		await only(env);
		await drain(env, queue);
		ingest = [];
		// A scheduled run that finds nothing new: the unchanged path
		await startHelpSync(env as never, 'system', { scheduled: true });
		await drain(env, queue);
		await settle();
		assert.equal(closed().length, 1);
		// A check that could not read the wiki, then can again
		ingest = [];
		await bucket.put(keys.status, JSON.stringify({ checkedAt: '2026-12-09T10:00:00Z', etag: null, result: 'error', commit: 'a'.repeat(40), error: 'GitHub answered 503', failures: 2 }));
		assert.equal((await checkHelpWiki(env as never))!.result, 'unchanged');
		await settle();
		assert.equal(closed().length, 1);
		// And no more once it is settled
		assert.equal((await checkHelpWiki(env as never))!.result, 'unchanged');
		await settle();
		assert.equal(closed().length, 1);
	});

	it('retries a step GitHub answered 503 for, with the same params, and finishes', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		let failures = 2;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (await recordIngest(url, init)) return new Response(null, { status: 202 });
			const file = fileUnder(url, `${DIST}/videos-admin/`) ?? '';
			if (file === 'bundle.ar.json' && failures-- > 0) return new Response('busy', { status: 503 });
			return new Response(a.files.get(file) ?? null, { status: a.files.has(file) ? 200 : 404 });
		}) as typeof fetch;
		const job = await only(env);
		await drain(env, queue);
		const done = (await getJob(env as never, job.id))!;
		assert.equal(done.status, 'succeeded', String(done.lastError));
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, a.manifest.commit);
		await settle();
		assert.equal(opened().length, 0);
	});

	it('gives up after the last attempt: failed, flagged with Sync now, the lease freed, its Retry from the manifest', async () => {
		const { queue, env, sql } = setup();
		const a = build('a'.repeat(40));
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (await recordIngest(url, init)) return new Response(null, { status: 202 });
			const file = fileUnder(url, `${DIST}/videos-admin/`) ?? '';
			if (file === 'bundle.en.json') return new Response('down', { status: 503 });
			return new Response(a.files.get(file) ?? null, { status: a.files.has(file) ? 200 : 404 });
		}) as typeof fetch;
		const job = await only(env);
		await drain(env, queue);
		await settle();
		const failed = (await getJob(env as never, job.id))!;
		assert.equal(failed.status, 'failed');
		assert.equal(failed.attempts, 6);
		assert.match(String(failed.lastError), /GitHub answered 503 for the en guide/);
		assert.deepEqual(failed.params, { step: 'manifest', force: true });
		assert.equal((failed.result as unknown as AdminHelpSyncProgress).steps.find((st) => st.id === 'download')!.state, 'failed');
		assert.equal(opened().length, 1);
		assert.equal(opened()[0]!.action!.title, 'The admin guide could not be synced from the wiki');
		const lease = sql.db.prepare('SELECT value FROM search_meta WHERE key = ?').get(HELP_SYNC_LEASE_KEY) as { value: string };
		assert.equal(lease.value, '');
	});

	it('holds a scheduled run back for 30 minutes after one failed on the same commit; a new commit or Sync now goes at once', async () => {
		const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
		const { queue, env } = setup();
		let live = build('b'.repeat(40), { dropId: used[0] }).files;
		serve(() => live);
		const t = Date.now() + 60_000;
		assert.equal((await checkHelpWiki(env as never, t))!.result, 'queued');
		await drain(env, queue);
		// The same broken commit, within 30 minutes: held
		const held = (await checkHelpWiki(env as never, t + 5 * 60_000))!;
		assert.equal(held.result, 'error');
		assert.match(String(held.error), /the last sync of bbbbbbb failed/);
		assert.equal(queue.length, 0);
		// A new commit within the pause: tried at once
		live = build('c'.repeat(40)).files;
		const fresh = (await checkHelpWiki(env as never, t + 6 * 60_000))!;
		assert.equal(fresh.result, 'queued');
		assert.equal(queue.length, 1);
		// Sync now is never held (the queued run is set aside first)
		queue.length = 0;
		const sql = (env.SEARCH_DB as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db;
		sql.prepare("UPDATE admin_jobs SET status = 'cancelled' WHERE status = 'queued'").run();
		live = build('b'.repeat(40), { dropId: used[0] }).files;
		const { existing } = await startHelpSync(env as never, 'admin-1');
		assert.equal(existing, false);
	});

	it('tries the same failed commit again once 30 minutes have passed', async () => {
		const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
		const { queue, env } = setup();
		serve(() => build('b'.repeat(40), { dropId: used[0] }).files);
		const t = Date.now() + 60_000;
		assert.equal((await checkHelpWiki(env as never, t))!.result, 'queued');
		await drain(env, queue);
		assert.equal((await checkHelpWiki(env as never, t + HELP_SYNC_FAILED_PAUSE_MS))!.result, 'queued');
		assert.equal(queue.length, 1);
	});

	it('gives up after 10 restarts when GitHub keeps serving two builds', async () => {
		const { env } = setup();
		const old = build('a'.repeat(40));
		const next = build('b'.repeat(40));
		serve(() => new Map([...next.files, ['bundle.en.json', old.files.get('bundle.en.json')!]]));
		const job = await only(env);
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		const delays = await drain(env, [{ body: { payload: { jobId: job.id } } }, ...waits], 1);
		assert.deepEqual(delays, []);
		await drain(env, waits, 100);
		await settle();
		const failed = (await getJob(env as never, job.id))!;
		assert.equal(failed.status, 'failed');
		assert.match(String(failed.lastError), /does not match the manifest/);
		assert.ok((failed.result as unknown as AdminHelpSyncProgress).log.some((l) => /10 of 10/.test(l.text)));
		assert.deepEqual(failed.params, { step: 'manifest', force: true });
		assert.equal(opened()[0]?.action?.title, 'The admin guide could not be synced from the wiki');
	});

	it('stops reading a file over its size cap, with or without a Content-Length, and refuses a picture that is not WebP', async () => {
		const { queue, env } = setup();
		let pulled = 0;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (await recordIngest(String(input), init)) return new Response(null, { status: 202 });
			// An endless manifest with no Content-Length
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled++;
					controller.enqueue(new Uint8Array(64 * 1024).fill(32));
				},
			});
			return new Response(stream, { status: 200 });
		}) as typeof fetch;
		const big = await only(env);
		await drain(env, queue);
		const failed = (await getJob(env as never, big.id))!;
		assert.equal(failed.status, 'failed');
		assert.equal(failed.attempts, 1, 'a size cap is not retried');
		assert.match(String(failed.lastError), /more than the 1048576 bytes/);
		assert.ok(pulled <= 20, `stopped reading after ${pulled} chunks`);

		// A declared size over the cap is refused before reading
		const b = build('b'.repeat(40));
		serve(() => new Map([...b.files, ['bundle.en.json', new Uint8Array(9 * 1024 * 1024)]]));
		const declared = await only(env);
		await drain(env, queue);
		assert.match(String((await getJob(env as never, declared.id))!.lastError), /the en guide is more than the 8388608 bytes/);

		const c = build('c'.repeat(40), { pictures: 1, notWebp: true });
		serve(() => c.files);
		const svg = await only(env);
		await drain(env, queue);
		const refused = (await getJob(env as never, svg.id))!;
		assert.equal(refused.status, 'failed');
		assert.match(String(refused.lastError), /is not a WebP image/);
	});

	it('runs one sync at a time: two starts at once queue one run, and a second run never works beside it', async () => {
		const { queue, bucket, env, sql } = setup();
		const a = build('a'.repeat(40));
		serve(() => a.files);
		const [x, y] = await Promise.all([startHelpSync(env as never, 'admin-1'), startHelpSync(env as never, 'admin-2')]);
		assert.equal([x, y].filter((r) => !r.existing).length, 1);
		const winner = x.existing ? y : x;
		const rows = sql.db.prepare('SELECT COUNT(*) AS n FROM admin_jobs WHERE target_id = ?').get(HELP_SYNC_TARGET.id) as { n: number };
		assert.equal(rows.n, 1);
		// A run made some other way (a Retry on Jobs) while the first holds the lease waits for it, then runs
		const other = await createJob(env as never, { kind: HELP_SYNC_JOB, targetKind: HELP_SYNC_TARGET.kind, targetId: HELP_SYNC_TARGET.id, params: { step: 'manifest', force: true }, actorId: 'admin-3' });
		queue.splice(0, queue.length, ...queue.filter((m) => (m.body as { payload: { jobId: string } }).payload.jobId === other.id), ...queue.filter((m) => (m.body as { payload: { jobId: string } }).payload.jobId !== other.id));
		const delays = await drain(env, queue, 60);
		assert.ok(delays.includes(60), 'the second run waited');
		assert.equal((await getJob(env as never, winner.job!.id))!.status, 'succeeded');
		const side = (await getJob(env as never, other.id))!;
		assert.equal(side.status, 'succeeded', 'never marked done without syncing');
		assert.ok(Date.parse(side.updatedAt) >= Date.parse((await getJob(env as never, winner.job!.id))!.finishedAt!));
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).jobId, other.id, 'it ran after the first');
		assert.equal(leaseOf(sql)?.value, '');
		// Once it ended, the next start queues a run
		assert.equal((await startHelpSync(env as never, 'admin-1')).existing, false);
	});

	it('takes over the lease of a run that ended without freeing it', async () => {
		const { queue, env, sql } = setup();
		serve(() => build('a'.repeat(40)).files);
		const first = await only(env);
		queue.length = 0;
		sql.db.prepare("UPDATE admin_jobs SET status = 'cancelled' WHERE id = ?").run(first.id);
		const { job, existing } = await startHelpSync(env as never, 'admin-1');
		assert.equal(existing, false);
		assert.notEqual(job!.id, first.id);
	});

	it('the switch never replaces a copy another run switched to meanwhile, nor one written while it switched', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		const b = build('b'.repeat(40));
		let live = a.files;
		serve(() => live);
		await only(env);
		await drain(env, queue);
		live = b.files;
		const job = await only(env);
		// Up to the switch step
		await drain(env, queue, 4);
		assert.equal((await getJob(env as never, job.id))!.params.step, 'switch');
		// Another run switched after this one read the manifest
		const shown = bucket.json(keys.current) as AdminHelpPointer;
		await bucket.put(keys.current, JSON.stringify({ ...shown, jobId: 'other', syncedAt: new Date(Date.now() + 60_000).toISOString() }));
		await drain(env, queue);
		const ended = (await getJob(env as never, job.id))!;
		assert.equal(ended.status, 'succeeded');
		assert.equal((ended.result as unknown as AdminHelpSyncProgress).steps.find((st) => st.id === 'switch')!.state, 'skipped');
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).jobId, 'other');

		// Written between this run's read and its write: the conditional put refuses, the run starts again
		await bucket.put(keys.current, JSON.stringify({ ...shown, syncedAt: '2026-01-01T00:00:00Z' }));
		const again = await only(env);
		await drain(env, queue, 4);
		const put = bucket.put.bind(bucket);
		let raced = false;
		bucket.put = (async (key: string, value: string | ArrayBuffer, opts?: never) => {
			if (key === keys.current && !raced) {
				raced = true;
				await put(key, JSON.stringify({ ...(bucket.json(keys.current) as AdminHelpPointer), jobId: 'racer' }));
			}
			return put(key, value, opts);
		}) as typeof bucket.put;
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		await drain(env, queue, 1);
		const restarted = (await getJob(env as never, again.id))!;
		assert.equal(restarted.params.step, 'manifest');
		assert.ok((restarted.result as unknown as AdminHelpSyncProgress).log.some((l) => /changed while this run switched/.test(l.text)));
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).jobId, 'racer');
	});

	it('the switch refuses a bundle that is no longer in storage as the manifest says', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		serve(() => a.files);
		const job = await only(env);
		await drain(env, queue, 4);
		await bucket.delete(keys.bundle(a.manifest.commit, 'ar'));
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		await drain(env, queue, 1);
		assert.equal(bucket.json(keys.current), null);
		assert.equal((await getJob(env as never, job.id))!.params.step, 'manifest');
	});

	it('reads GitHub pinned to the help-dist commit, conditionally, without a cache, and falls back to the branch', async () => {
		const { queue, bucket, env } = setup();
		delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
		const a = build('a'.repeat(40), { pictures: 1 });
		const head = '1'.repeat(40);
		const raw = `https://raw.githubusercontent.com/Al-Ummah-Now/AlUmmahNowWiki/${head}/videos-admin/`;
		const branch = 'https://raw.githubusercontent.com/Al-Ummah-Now/AlUmmahNowWiki/help-dist/videos-admin/';
		let apiDown = false;
		const seen: { url: string; init?: RequestInit }[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (await recordIngest(url, init)) return new Response(null, { status: 202 });
			seen.push({ url, init });
			const u = new URL(url);
			if (u.hostname === 'api.github.com' && u.pathname === '/repos/Al-Ummah-Now/AlUmmahNowWiki/commits/help-dist') {
				if (apiDown) return new Response('rate limited', { status: 403 });
				if (new Headers(init?.headers).get('if-none-match') === '"h1"') return new Response(null, { status: 304 });
				return new Response(head, { status: 200, headers: { etag: '"h1"' } });
			}
			const file = fileUnder(url, raw) ?? fileUnder(url, branch);
			return file && a.files.has(file) ? new Response(a.files.get(file)!, { status: 200, headers: { etag: '"m1"' } }) : new Response('not found', { status: 404 });
		}) as typeof fetch;
		const t = Date.now();
		assert.equal((await checkHelpWiki(env as never, t))!.result, 'queued');
		await drain(env, queue);
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, a.manifest.commit);
		const files = seen.filter((x) => new URL(x.url).hostname === 'raw.githubusercontent.com');
		assert.ok(files.length >= 4);
		for (const f of files) assert.ok(fileUnder(f.url, raw), f.url);
		for (const f of seen) {
			assert.equal(f.init?.cache, 'no-store');
			assert.ok(f.init?.signal instanceof AbortSignal);
			assert.ok(new Headers(f.init?.headers).get('user-agent'));
		}
		const status = bucket.json(keys.status) as AdminHelpCheckStatus;
		assert.equal(status.head, head);
		assert.equal(status.headEtag, '"h1"');
		// The next check: one conditional request, answered 304, nothing else
		seen.length = 0;
		assert.equal((await checkHelpWiki(env as never, t + 300_000))!.result, 'unchanged');
		assert.deepEqual(seen.map((x) => x.url), ['https://api.github.com/repos/Al-Ummah-Now/AlUmmahNowWiki/commits/help-dist']);
		// GitHub's API refuses (a rate limit): the branch is read instead
		apiDown = true;
		seen.length = 0;
		assert.equal((await checkHelpWiki(env as never, t + 600_000))!.result, 'unchanged');
		assert.ok(seen.some((x) => fileUnder(x.url, branch) === 'manifest.json'));
	});

	it('uses the conditional branch manifest through a GitHub rate limit and retries the head at reset', async (t) => {
		const { bucket, env, queue } = setup();
		delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
		const now = Math.floor(Date.now() / 1000) * 1000;
		const reset = now + 20 * 60_000;
		const a = build('a'.repeat(40));
		const head = '1'.repeat(40);
		const branchBase = adminHelpDistUrl('videos-admin', '');
		const pinnedBase = adminHelpDistUrlAt(head, 'videos-admin', '');
		const branch = branchBase + 'manifest.json';
		const seen: { url: string; etag: string | null }[] = [];
		const info = t.mock.method(logger, 'info', () => {});
		const warn = t.mock.method(logger, 'warn', () => {});
		let limited = true;
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (await recordIngest(url, init)) return new Response(null, { status: 202 });
			const etag = new Headers(init?.headers).get('if-none-match');
			seen.push({ url, etag });
			if (url === ADMIN_HELP_DIST_HEAD_URL) {
				return limited ? new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset / 1000) } }) : new Response(head);
			}
			if (url === branch && etag === '"manifest"') return new Response(null, { status: 304 });
			const file = fileUnder(url, branchBase) ?? fileUnder(url, pinnedBase);
			return file && a.files.has(file) ? new Response(a.files.get(file)!, { headers: { etag: '"manifest"' } }) : new Response(null, { status: 404 });
		};
		const first = await checkHelpWiki(env as never, now);
		assert.equal(first?.result, 'queued');
		assert.equal(bucket.json(keys.status).headRateLimitedUntil, reset);
		assert.deepEqual(seen.map((r) => r.url), [ADMIN_HELP_DIST_HEAD_URL, branch]);
		await drain(env, queue);
		assert.equal(bucket.json(keys.current).commit, a.manifest.commit);
		assert.equal(seen.filter((r) => r.url === ADMIN_HELP_DIST_HEAD_URL).length, 1, 'the queued sync also uses the branch');
		seen.length = 0;
		for (const minutes of [5, 10, 15]) {
			assert.equal((await checkHelpWiki(env as never, now + minutes * 60_000))?.result, 'unchanged');
		}
		assert.deepEqual(seen, Array(3).fill({ url: branch, etag: '"manifest"' }));
		assert.equal(warn.mock.callCount(), 0);
		assert.equal(info.mock.calls.filter((call) => call.arguments[0].includes('rate limited')).length, 1);

		limited = false;
		seen.length = 0;
		const recovered = await checkHelpWiki(env as never, reset);
		assert.equal(recovered?.head, head);
		assert.equal(recovered?.result, 'unchanged');
		assert.equal(bucket.json(keys.status).headRateLimitedUntil, undefined);
		assert.equal(seen[0]?.url, ADMIN_HELP_DIST_HEAD_URL);
	});

	it('keeps a bounded cooldown when the branch manifest also fails', async (t) => {
		t.mock.method(logger, 'warn', () => {});
		const now = Date.now();
		for (const [apiResponse, minutes] of [
			[new Response('API rate limit exceeded', { status: 403 }), 30],
			[new Response(null, { status: 429 }), 30],
			[new Response(null, { status: 429, headers: { 'retry-after': '900' } }), 15],
			[new Response(null, { status: 403, headers: { 'retry-after': '7200' } }), 60],
		] as const) {
			const { bucket, env } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			let attempts = 0;
			globalThis.fetch = async (input) => {
				if (String(input) !== ADMIN_HELP_DIST_HEAD_URL) return new Response(null, { status: 503 });
				attempts++;
				return apiResponse;
			};
			assert.equal((await checkHelpWiki(env as never, now))?.result, 'error');
			assert.equal((await checkHelpWiki(env as never, now + 300_000))?.failures, 2);
			assert.equal(attempts, 1);
			assert.equal(bucket.json(keys.status).headRateLimitedUntil, now + minutes * 60_000);
		}
	});

	it('warns on other GitHub head errors and retries on the next check', async (t) => {
		const { bucket, env } = setup();
		delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
		const warn = t.mock.method(logger, 'warn', () => {});
		const commit = 'a'.repeat(40);
		await bucket.put(keys.current, JSON.stringify({ commit }));
		const errors = [503, 403];
		globalThis.fetch = async (input, init) => {
			if (await recordIngest(String(input), init)) return new Response(null, { status: 202 });
			if (String(input) === ADMIN_HELP_DIST_HEAD_URL) return new Response('Forbidden', { status: errors.shift(), headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '2000000000' } });
			return Response.json({ commit });
		};
		const now = Date.now();
		for (const time of [now, now + 300_000]) {
			assert.equal((await checkHelpWiki(env as never, time))?.result, 'unchanged');
			assert.equal(bucket.json(keys.status).headRateLimitedUntil, undefined);
		}
		assert.equal(errors.length, 0);
		assert.deepEqual(warn.mock.calls.map((call) => call.arguments[1]?.error), ['GitHub answered 503 for the help-dist commit', 'GitHub answered 403 for the help-dist commit']);
	});

	it('persists a rate limit discovered during a manual sync and before dispatching a queued worker', async (t) => {
		t.mock.method(logger, 'info', () => {});
		const warn = t.mock.method(logger, 'warn', () => {});

		// 1. Manual sync discovers a 30-minute Retry-After and persists it before fetching the manifest
		{
			const { bucket, env, queue } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			const a = build('a'.repeat(40));
			const branchBase = adminHelpDistUrl('videos-admin', '');
			let headCalls = 0;
			globalThis.fetch = async (input, init) => {
				const url = String(input);
				if (await recordIngest(url, init)) return new Response(null, { status: 202 });
				if (url === ADMIN_HELP_DIST_HEAD_URL) {
					headCalls++;
					return new Response('rate limit exceeded', { status: 403, headers: { 'retry-after': '1800' } });
				}
				const file = fileUnder(url, branchBase);
				return file && a.files.has(file) ? new Response(a.files.get(file)!, { headers: { etag: '"m1"' } }) : new Response('not found', { status: 404 });
			};
			await only(env);
			await drain(env, queue);
			assert.equal(bucket.json(keys.current).commit, a.manifest.commit);
			assert.equal(headCalls, 1);
			const saved = bucket.json(keys.status) as AdminHelpCheckStatus;
			assert.ok((saved.headRateLimitedUntil ?? 0) > Date.now() + 25 * 60_000);
			assert.equal((await checkHelpWiki(env as never, Date.now() + 60_000))?.result, 'unchanged');
			assert.equal(headCalls, 1, 'next scheduled check honors the manual sync cooldown');
		}

		// 2. Scheduled check saves the cooldown before dispatching to the queue (even if the worker runs immediately during send)
		{
			const { bucket, env, queue } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			const a = build('b'.repeat(40));
			const branchBase = adminHelpDistUrl('videos-admin', '');
			let headCalls = 0;
			globalThis.fetch = async (input, init) => {
				const url = String(input);
				if (await recordIngest(url, init)) return new Response(null, { status: 202 });
				if (url === ADMIN_HELP_DIST_HEAD_URL) {
					headCalls++;
					return new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 1200) } });
				}
				const file = fileUnder(url, branchBase);
				return file && a.files.has(file) ? new Response(a.files.get(file)!, { headers: { etag: '"m2"' } }) : new Response('not found', { status: 404 });
			};
			const origSend = (env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send;
			let ranInline = false;
			(env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send = async (body: unknown) => {
				await origSend(body);
				if (!ranInline) {
					ranInline = true;
					await drain(env, queue, 1);
				}
			};
			const now = Date.now();
			assert.equal((await checkHelpWiki(env as never, now))?.result, 'queued');
			assert.equal(ranInline, true);
			assert.equal(headCalls, 1, 'worker dispatched before checkHelpWiki returns sees the saved cooldown');
		}

		assert.equal(warn.mock.callCount(), 0);
	});

	it('does not treat a permission 403 with x-ratelimit-reset as a rate limit, and ignores primary reset on secondary limits', async (t) => {
		const warn = t.mock.method(logger, 'warn', () => {});
		const info = t.mock.method(logger, 'info', () => {});
		const now = Math.floor(Date.now() / 1000) * 1000;
		const commit = 'c'.repeat(40);

		// Permission 403 with only x-ratelimit-reset (no x-ratelimit-remaining) must warn and NOT set cooldown
		{
			const { bucket, env } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			await bucket.put(keys.current, JSON.stringify({ commit }));
			globalThis.fetch = async (input, init) => {
				if (await recordIngest(String(input), init)) return new Response(null, { status: 202 });
				if (String(input) === ADMIN_HELP_DIST_HEAD_URL) {
					return new Response('Resource not accessible by integration', {
						status: 403,
						headers: { 'x-ratelimit-reset': String(now / 1000 + 900) },
					});
				}
				return Response.json({ commit });
			};
			assert.equal((await checkHelpWiki(env as never, now))?.result, 'unchanged');
			assert.equal(bucket.json(keys.status).headRateLimitedUntil, undefined);
			assert.equal(warn.mock.callCount(), 1);
		}

		// Secondary rate limit 403 with primary remaining=50 and primary reset 2s away must use default 30m fallback, not 2s
		{
			const { bucket, env } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			await bucket.put(keys.current, JSON.stringify({ commit }));
			globalThis.fetch = async (input, init) => {
				if (await recordIngest(String(input), init)) return new Response(null, { status: 202 });
				if (String(input) === ADMIN_HELP_DIST_HEAD_URL) {
					return new Response('You have exceeded a secondary rate limit', {
						status: 403,
						headers: { 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': String(now / 1000 + 2) },
					});
				}
				return Response.json({ commit });
			};
			assert.equal((await checkHelpWiki(env as never, now))?.result, 'unchanged');
			assert.equal(bucket.json(keys.status).headRateLimitedUntil, now + 30 * 60_000);
			assert.equal(info.mock.callCount(), 1);
		}
	});

	it('preserves a cooldown saved concurrently by a dispatched worker and aborts if saving the cooldown fails', async (t) => {
		t.mock.method(logger, 'info', () => {});
		t.mock.method(logger, 'warn', () => {});

		// 1. Scheduled check succeeds on head, dispatches worker which hits 429 and saves cooldown; final check write preserves it
		{
			const { bucket, env, queue } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			const a = build('d'.repeat(40));
			const head = '2'.repeat(40);
			const pinnedBase = adminHelpDistUrlAt(head, 'videos-admin', '');
			const branchBase = adminHelpDistUrl('videos-admin', '');
			let headCalls = 0;
			globalThis.fetch = async (input, init) => {
				const url = String(input);
				if (await recordIngest(url, init)) return new Response(null, { status: 202 });
				if (url === ADMIN_HELP_DIST_HEAD_URL) {
					headCalls++;
					if (headCalls === 1) return new Response(head, { status: 200, headers: { etag: '"h2"' } });
					return new Response('rate limited', { status: 429, headers: { 'retry-after': '1800' } });
				}
				const file = fileUnder(url, pinnedBase) ?? fileUnder(url, branchBase);
				return file && a.files.has(file) ? new Response(a.files.get(file)!, { headers: { etag: '"m3"' } }) : new Response('not found', { status: 404 });
			};
			const origSend = (env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send;
			let ranInline = false;
			(env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send = async (body: unknown) => {
				await origSend(body);
				if (!ranInline) {
					ranInline = true;
					await drain(env, queue, 1);
				}
			};
			const now = Date.now();
			const check = await checkHelpWiki(env as never, now);
			assert.equal(check?.result, 'queued');
			assert.equal(ranInline, true);
			assert.equal(headCalls, 2);
			const saved = bucket.json(keys.status) as AdminHelpCheckStatus;
			assert.ok((saved.headRateLimitedUntil ?? 0) > now + 25 * 60_000, 'final status.json write preserves the worker cooldown');
			// Finish remaining job steps and run the next scheduled check: must NOT hit head API again
			await drain(env, queue);
			assert.equal((await checkHelpWiki(env as never, now + 300_000))?.result, 'unchanged');
			assert.equal(headCalls, 2, 'next scheduled check honors the preserved worker cooldown');
		}

		// 2. If saving the cooldown to R2 fails, scheduled check aborts before fetching manifest or dispatching on 3rd failure
		{
			const { bucket, env, queue } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			const now = Date.now();
			await bucket.put(keys.status, JSON.stringify({ checkedAt: new Date(now - 60_000).toISOString(), head: null, headEtag: null, etag: null, commit: null, result: 'error', error: 'prior', failures: 2 }));
			let manifestCalls = 0;
			globalThis.fetch = async (input, init) => {
				const url = String(input);
				if (await recordIngest(url, init)) return new Response(null, { status: 202 });
				if (url === ADMIN_HELP_DIST_HEAD_URL) return new Response(null, { status: 429, headers: { 'retry-after': '1200' } });
				manifestCalls++;
				return new Response('should not be called', { status: 500 });
			};
			const origPut = bucket.put.bind(bucket);
			let failStatusPut = true;
			bucket.put = async (key, value, opts) => {
				if (key === keys.status && failStatusPut) throw new Error('R2 write failed');
				return origPut(key, value, opts);
			};
			const result = await checkHelpWiki(env as never, now);
			assert.equal(result?.result, 'error');
			assert.equal(manifestCalls, 0, 'manifest is not fetched when cooldown persistence fails');
			assert.equal(queue.length, 0, '3rd failure does not dispatch a worker without persisted cooldown');

			// 3. Manual sync also fails fast before fetching manifest when cooldown persistence fails
			const job = await only(env);
			await assert.rejects(() => runHelpSyncJob(env as never, job), /R2 write failed/);
			assert.equal(manifestCalls, 0, 'manual sync does not fetch manifest when cooldown persistence fails');
			failStatusPut = false;
		}

		// 4. A transient R2 body-read error during final status write must NOT erase a worker's active cooldown
		{
			const { bucket, env, queue } = setup();
			delete (env as { HELP_DIST_URL?: string }).HELP_DIST_URL;
			const a = build('e'.repeat(40));
			const head = '3'.repeat(40);
			const pinnedBase = adminHelpDistUrlAt(head, 'videos-admin', '');
			const branchBase = adminHelpDistUrl('videos-admin', '');
			let headCalls = 0;
			globalThis.fetch = async (input, init) => {
				const url = String(input);
				if (await recordIngest(url, init)) return new Response(null, { status: 202 });
				if (url === ADMIN_HELP_DIST_HEAD_URL) {
					headCalls++;
					if (headCalls === 1) return new Response(head, { status: 200, headers: { etag: '"h3"' } });
					return new Response('rate limited', { status: 429, headers: { 'retry-after': '1800' } });
				}
				const file = fileUnder(url, pinnedBase) ?? fileUnder(url, branchBase);
				return file && a.files.has(file) ? new Response(a.files.get(file)!, { headers: { etag: '"m4"' } }) : new Response('not found', { status: 404 });
			};
			const origGet = bucket.get.bind(bucket);
			let failNextStatusRead = false;
			bucket.get = async (key) => {
				const obj = await origGet(key);
				if (key === keys.status && obj && failNextStatusRead) {
					failNextStatusRead = false;
					return { ...obj, json: async () => { throw new Error('R2 read aborted'); } };
				}
				return obj;
			};
			const origSend = (env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send;
			let ranInline = false;
			(env.ADMIN_JOBS_QUEUE as { send: (body: unknown) => Promise<void> }).send = async (body: unknown) => {
				await origSend(body);
				if (!ranInline) {
					ranInline = true;
					await drain(env, queue, 1);
					failNextStatusRead = true;
				}
			};
			const now = Date.now();
			await checkHelpWiki(env as never, now);
			assert.equal(ranInline, true);
			const saved = bucket.json(keys.status) as AdminHelpCheckStatus;
			assert.ok((saved.headRateLimitedUntil ?? 0) > now + 25 * 60_000, 'failed status body read leaves worker cooldown intact');
		}
	});

	it('writes only a full commit SHA to status.json', async () => {
		const { bucket, env } = setup();
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => ((await recordIngest(String(input), init)) ? new Response(null, { status: 202 }) : new Response(JSON.stringify({ commit: '<img src=x>' }), { status: 200 }))) as typeof fetch;
		const s = (await checkHelpWiki(env as never))!;
		assert.equal(s.result, 'error');
		assert.match(String(s.error), /names no wiki commit/);
		assert.equal((bucket.json(keys.status) as AdminHelpCheckStatus).commit, null);
	});

	it('a start leaves alone a lease whose run is still being created, and takes over one that never was', async () => {
		const { env, sql } = setup();
		serve(() => build('a'.repeat(40)).files);
		setLease(sql, 'starting-now');
		const busy = await startHelpSync(env as never, 'admin-1');
		assert.deepEqual(busy, { job: null, existing: true });
		assert.equal((sql.db.prepare('SELECT COUNT(*) AS n FROM admin_jobs').get() as { n: number }).n, 0);
		setLease(sql, 'never-created', Date.now() - 61_000);
		const fresh = await startHelpSync(env as never, 'admin-1');
		assert.equal(fresh.existing, false);
		assert.equal(leaseOf(sql)?.value, fresh.job!.id);
	});

	it('a Retry on Jobs runs even when an ended run still holds the lease', async () => {
		const { queue, bucket, env, sql } = setup();
		const used = ADMIN_HELP_USED_IDS['videos-admin'] ?? [];
		let live = build('b'.repeat(40), { dropId: used[0] }).files;
		serve(() => live);
		const j1 = await only(env);
		await drain(env, queue);
		assert.equal((await getJob(env as never, j1.id))!.status, 'failed');
		// J2 ended (cancelled) without freeing the lease
		const j2 = await only(env);
		queue.length = 0;
		sql.db.prepare("UPDATE admin_jobs SET status = 'cancelled' WHERE id = ?").run(j2.id);
		setLease(sql, j2.id);
		live = build('c'.repeat(40)).files;
		await retryJob(env as never, j1.id);
		await drain(env, queue);
		assert.equal((await getJob(env as never, j1.id))!.status, 'succeeded');
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).jobId, j1.id);
	});

	it('frees the lease when the queue refuses the run, when it is cancelled, and when the queue gives up on it', async () => {
		const { queue, env, sql } = setup();
		serve(() => build('a'.repeat(40)).files);
		const q = env.ADMIN_JOBS_QUEUE as { send: unknown };
		const send = q.send;
		q.send = async () => {
			throw new Error('queue unavailable');
		};
		const refused = await startHelpSync(env as never, 'admin-1');
		assert.equal(refused.job!.status, 'failed');
		assert.equal(leaseOf(sql)?.value, '');
		q.send = send;

		const cancelled = await only(env);
		assert.equal(leaseOf(sql)?.value, cancelled.id);
		await cancelJob(env as never, cancelled.id);
		assert.equal(leaseOf(sql)?.value, '');
		queue.length = 0;

		const dropped = await only(env);
		await onHelpSyncFailed(env as never, dropped, 'Could not start the job: D1 down');
		await settle();
		assert.equal(leaseOf(sql)?.value, '');
		assert.equal(opened()[0]?.action?.title, 'The admin guide could not be synced from the wiki');
	});

	it('a run cancelled mid-way and retried reads the wiki again from the manifest', async () => {
		const { queue, env } = setup();
		serve(() => build('a'.repeat(40), { pictures: 2 }).files);
		const job = await only(env);
		await drain(env, queue, 3);
		assert.equal((await getJob(env as never, job.id))!.params.step, 'pictures');
		await cancelJob(env as never, job.id);
		queue.length = 0;
		await retryJob(env as never, job.id, { allowCancelled: true });
		await drain(env, queue, 1);
		const again = (await getJob(env as never, job.id))!;
		assert.equal(again.params.step, 'download', 'the retried run read the manifest first');
		assert.ok((again.result as unknown as AdminHelpSyncProgress).log.some((l) => /starts again from the manifest \(it was at pictures\)/.test(l.text)));
		await drain(env, queue);
		assert.equal((await getJob(env as never, job.id))!.status, 'succeeded');
	});

	it('a run that lost its lease never switches, and one that loses it after switching leaves the clean-up and the Errors item alone', async () => {
		const { queue, bucket, env, sql } = setup();
		const builds = ['a', 'b', 'c'].map((ch) => build(ch.repeat(40), { pictures: 1 }));
		let live = builds[0]!.files;
		serve(() => live);
		await only(env);
		await drain(env, queue);
		live = builds[1]!.files;
		await only(env);
		await drain(env, queue);
		// c: up to the switch, then another (active) run takes the lapsed lease
		live = builds[2]!.files;
		const job = await only(env);
		await drain(env, queue, 4);
		const other = await createJob(env as never, { kind: HELP_SYNC_JOB, targetKind: HELP_SYNC_TARGET.kind, targetId: HELP_SYNC_TARGET.id, params: { step: 'manifest' }, actorId: 'admin-2' });
		const others = queue.filter((m) => (m.body as { payload: { jobId: string } }).payload.jobId === other.id);
		queue.splice(0, queue.length, ...queue.filter((m) => !others.includes(m)));
		// Taken once this delivery is under way (the switch reads the bundles' metadata first)
		const head = bucket.head.bind(bucket);
		bucket.head = (async (key: string) => {
			setLease(sql, other.id);
			return head(key);
		}) as typeof bucket.head;
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		const send = (env.ADMIN_JOBS_QUEUE as { send: unknown }).send;
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		await drain(env, queue, 1);
		bucket.head = head;
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, 'b'.repeat(40), 'no switch without the lease');
		assert.ok(((await getJob(env as never, job.id))!.result as unknown as AdminHelpSyncProgress).log.some((l) => /lost its turn/.test(l.text)));
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = send;

		// Lost between the switch and the clean-up: a's copy stays, and the Errors item is not closed by this run
		setLease(sql, job.id);
		sql.db.prepare("UPDATE admin_jobs SET status = 'cancelled' WHERE id = ?").run(other.id);
		await drain(env, waits);
		while (queue.length && (await getJob(env as never, job.id))!.params.step !== 'switch') await drain(env, queue, 1);
		const put = bucket.put.bind(bucket);
		bucket.put = (async (key: string, value: string | ArrayBuffer, opts?: never) => {
			const out = await put(key, value, opts);
			if (key === keys.current && out) setLease(sql, 'someone-else');
			return out;
		}) as typeof bucket.put;
		ingest = [];
		await drain(env, queue);
		await settle();
		assert.equal((bucket.json(keys.current) as AdminHelpPointer).commit, 'c'.repeat(40));
		assert.ok([...bucket.objects.keys()].some((k) => k.startsWith(`${keys.copyPrefix}${'a'.repeat(40)}/`)), 'the old copy is left to the run holding the lease');
		assert.equal(closed().length, 0);
	});

	it('the scheduled check closes the Errors item under the cron ctx, also after a failed Sync now of the commit shown', async () => {
		const { queue, bucket, env } = setup();
		const a = build('a'.repeat(40));
		let down = false;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (await recordIngest(url, init)) return new Response(null, { status: 202 });
			const file = fileUnder(url, `${DIST}/videos-admin/`) ?? '';
			if (down && file === 'manifest.json') return new Response('down', { status: 503 });
			return new Response(a.files.get(file) ?? null, { status: a.files.has(file) ? 200 : 404 });
		}) as typeof fetch;
		await only(env);
		await drain(env, queue);
		assert.equal((await checkHelpWiki(env as never))!.result, 'unchanged');
		// Sync now of the same commit fails on GitHub errors
		down = true;
		const failed = await only(env);
		await drain(env, queue);
		assert.equal((await getJob(env as never, failed.id))!.status, 'failed');
		down = false;
		ingest = [];
		const kept: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => void kept.push(p) };
		assert.equal((bucket.json(keys.status) as AdminHelpCheckStatus).result, 'unchanged');
		assert.equal((await checkHelpWiki(env as never, Date.now(), ctx as never))!.result, 'unchanged');
		assert.ok(kept.length >= 1, 'the post is kept alive with the cron ctx');
		await Promise.all(kept);
		assert.equal(closed().length, 1);
	});

	it('starts again from the manifest when a picture does not match it', async () => {
		const { queue, env } = setup();
		const a = build('a'.repeat(40), { pictures: 1 });
		const name = Object.keys(a.manifest.pictures)[0]!;
		let wrong = true;
		serve(() => (wrong ? new Map([...a.files, [`pictures/${name}`, webp('another build')]]) : a.files));
		const job = await only(env);
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		queue.length = 0;
		await drain(env, [{ body: { payload: { jobId: job.id } } }, ...waits], 1);
		await drain(env, waits, 3);
		const restarted = (await getJob(env as never, job.id))!;
		assert.equal(restarted.params.step, 'manifest');
		assert.equal(restarted.params.tries, 1);
		assert.ok((restarted.result as unknown as AdminHelpSyncProgress).log.some((l) => l.text.includes(`the picture ${name} does not match the manifest`)));
		wrong = false;
		await drain(env, waits);
		assert.equal((await getJob(env as never, job.id))!.status, 'succeeded');
	});

	it('keeps a failed check’s message short enough for the job record', async () => {
		const { queue, env } = setup();
		serve(() => build('a'.repeat(40), { badPages: 30 }).files);
		const job = await only(env);
		await drain(env, queue);
		const failed = (await getJob(env as never, job.id))!;
		assert.equal(failed.status, 'failed');
		assert.match(String(failed.lastError), /unknown kind tour/);
		assert.ok(String(failed.lastError).length <= 2001, String(String(failed.lastError).length));
	});

	it('runs on every 5-minute tick, and every fifth minute of the 1-minute cron', () => {
		assert.equal(helpCheckDue('*/5 * * * *', Date.parse('2026-12-09T10:03:00Z')), true);
		assert.equal(helpCheckDue('* * * * *', Date.parse('2026-12-09T10:05:00Z')), true);
		assert.equal(helpCheckDue('* * * * *', Date.parse('2026-12-09T10:06:00Z')), false);
	});
});
