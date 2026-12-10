/**
 * Help sync (wiki AUN-ADMIN-HELP AH-22): the admin guide copied from the wiki's help-dist into
 * global_settings, through the real admin-jobs consumer (node:sqlite admin_jobs) with GitHub mocked.
 * Covers the five steps, the scheduled check, a copy that fails its check, GitHub's cache serving two
 * builds, and the clean-up of old copies.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { ADMIN_HELP_USED_IDS, adminHelpKeys, type AdminJob, type AdminHelpCheckStatus, type AdminHelpPointer, type AdminHelpSyncProgress } from '@al-ummah/shared-types';
import { getJob, handleAdminJobBatch, type JobMessage } from '../src/lib/admin/jobs';
import { HELP_SYNC_TARGET, checkHelpWiki, helpCheckDue, runHelpSyncJob, startHelpSync } from '../src/lib/help/sync';
import { SqliteD1 } from './search-sqlite-d1';

const DIST = 'https://help-dist.test/dist';
const keys = adminHelpKeys('videos-admin');
const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** An R2 bucket in memory that keeps bytes, metadata and lists like R2. */
class Bucket {
	objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string> }>();
	async get(key: string) {
		const o = this.objects.get(key);
		if (!o) return null;
		return { key, customMetadata: o.customMetadata, json: async () => JSON.parse(new TextDecoder().decode(o.body)), text: async () => new TextDecoder().decode(o.body), arrayBuffer: async () => o.body.buffer };
	}
	async head(key: string) {
		const o = this.objects.get(key);
		return o ? { key, customMetadata: o.customMetadata } : null;
	}
	async put(key: string, value: string | ArrayBuffer, opts?: { customMetadata?: Record<string, string> }) {
		const body = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
		this.objects.set(key, { body, customMetadata: opts?.customMetadata });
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
function build(commit: string, opts: { pictures?: number; dropId?: string; arExtraPage?: boolean } = {}) {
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
		pages: locale === 'ar' && opts.arExtraPage ? [page(locale), page(locale, 'costs.overview')] : [page(locale)],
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
		const body = new TextEncoder().encode(`webp ${commit} ${i}`);
		files.set(`pictures/${name}`, body);
		pictures[name] = sha(body).slice(0, 16);
	}
	const manifest = { schema: 1, app: 'videos-admin', commit, commitDate: '2026-12-09T10:00:00Z', builtAt: '2026-12-09T10:01:00Z', repo: 'Al-Ummah-Now/AlUmmahNowWiki', pages: 1, bundles, pictures, ids: ['platform.settings', ...used] };
	files.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
	return { files, manifest };
}

/** GitHub's raw host serving one build (or, per file, another), with ETags. */
function serve(current: () => Map<string, Uint8Array>, calls: string[] = []) {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push(url);
		if (!url.startsWith(`${DIST}/videos-admin/`)) return new Response(null, { status: 202 }); // error ingest
		const file = url.slice(`${DIST}/videos-admin/`.length);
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
		ERRORS_INGEST_URL: 'https://admin.api.qa.example/internal/errors',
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
			await handleAdminJobBatch({ messages: [msg] }, env as never, { 'help.sync': (e, j) => runHelpSyncJob(e as never, j) }, async () => undefined);
			if (!retried || attempts > 5) break;
			attempts++;
		}
	}
	return delays;
}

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
		queue.length = 0;
		// Deliver the manifest and the download step; the download sees the stale bundle
		await drain(env, [{ body: { payload: { jobId: job.id } } }], 1);
		const afterManifest = (await getJob(env as never, job.id))!;
		assert.equal(afterManifest.params.step, 'download');
		const pending = { body: { payload: { jobId: job.id } } };
		const waits: { body: unknown; delaySeconds?: number }[] = [];
		(env.ADMIN_JOBS_QUEUE as { send: unknown }).send = async (body: unknown, o?: { delaySeconds?: number }) => void waits.push({ body, delaySeconds: o?.delaySeconds });
		await drain(env, [pending], 1);
		assert.equal(waits[0]?.delaySeconds, 60);
		const waiting = (await getJob(env as never, job.id))!;
		assert.equal(waiting.params.step, 'manifest');
		assert.equal(waiting.params.tries, 1);
		stale = false;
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
		globalThis.fetch = (async (input: RequestInfo | URL) => (String(input).startsWith(DIST) ? new Response('down', { status: 503 }) : new Response(null, { status: 202 }))) as typeof fetch;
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

	it('runs on every 5-minute tick, and every fifth minute of the 1-minute cron', () => {
		assert.equal(helpCheckDue('*/5 * * * *', Date.parse('2026-12-09T10:03:00Z')), true);
		assert.equal(helpCheckDue('* * * * *', Date.parse('2026-12-09T10:05:00Z')), true);
		assert.equal(helpCheckDue('* * * * *', Date.parse('2026-12-09T10:06:00Z')), false);
	});
});
