/**
 * How long R2 keeps upload originals (Video providers → Cloudflare R2 settings → Keep upload
 * originals): the defaults (the old wrangler vars' 30 / 90), the range (7..90, max ≥ retention),
 * the stored document, the cache, the internal routes admin-api calls, and the sweep using it.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { originalManifestKey, ORIGINALS_RETENTION_KEY } from '@al-ummah/shared-types';
import {
	clearOriginalsRetentionCache,
	effectiveOriginalsRetention,
	OriginalsRetentionError,
	readOriginalsRetentionView,
	saveOriginalsRetention,
} from '../src/lib/media/originals-retention';
import { originalsSweepWindow, sweepOriginals, sweepOriginalsPage, ORIGINALS_SWEEP_PAGE } from '../src/lib/media/originals';
import { ORIGINALS_SWEEP_JOB, ORIGINALS_SWEEP_TARGET, runOriginalsSweepStep, startOriginalsSweep } from '../src/lib/media/originals-sweep-job';
import { initialMedia } from '../src/lib/media/refs';
import { getJob, handleAdminJobBatch, type JobMessage } from '../src/lib/admin/jobs';
import { ADMIN_JOB_HANDLERS } from '../src/lib/admin/service';
import { createMediaInternalRouter } from '../src/endpoints/media/mediaInternal';
import { SqliteD1 } from './search-sqlite-d1';
import { JobsQueue, MemoryBucket } from './helpers';

const T = Date.parse('2026-12-09T12:00:00Z');
const DAY = 86_400_000;

describe('the originals retention setting', () => {
	beforeEach(() => clearOriginalsRetentionCache());

	it('defaults to 30 and 90 days when nothing is stored', async () => {
		const view = await readOriginalsRetentionView({ global_settings: new MemoryBucket() as never }, true, T);
		assert.deepEqual([view.retentionDays, view.maxDays, view.isDefault, view.range], [30, 90, true, { min: 7, max: 90 }]);
		assert.deepEqual(await effectiveOriginalsRetention({}, T), { retentionDays: 30, maxDays: 90 });
	});

	it('saves both values with who and when, and reads them back', async () => {
		const bucket = new MemoryBucket();
		const env = { global_settings: bucket as never };
		const view = await saveOriginalsRetention(env, { retentionDays: 14, maxDays: 60 }, 'super-1', T);
		assert.deepEqual([view.retentionDays, view.maxDays, view.isDefault, view.updatedBy], [14, 60, false, 'super-1']);
		assert.deepEqual(JSON.parse(bucket.store.get(ORIGINALS_RETENTION_KEY)!), { retentionDays: 14, maxDays: 60, updatedAt: new Date(T).toISOString(), updatedBy: 'super-1' });
		clearOriginalsRetentionCache();
		assert.deepEqual(await effectiveOriginalsRetention(env, T), { retentionDays: 14, maxDays: 60 });
	});

	it('refuses values out of range, names the field and keeps the stored value', async () => {
		const bucket = new MemoryBucket();
		const env = { global_settings: bucket as never };
		await saveOriginalsRetention(env, { retentionDays: 20, maxDays: 40 }, 'a', T);
		const cases: [unknown, unknown, string, string][] = [
			[6, 90, 'out_of_range', 'retentionDays'],
			[91, 91, 'out_of_range', 'retentionDays'],
			[30, 91, 'out_of_range', 'maxDays'],
			[30, 20, 'max_below_retention', 'maxDays'],
			[7.5, 30, 'not_whole_number', 'retentionDays'],
			[30, '60', 'not_whole_number', 'maxDays'],
		];
		for (const [retentionDays, maxDays, problem, field] of cases) {
			await assert.rejects(saveOriginalsRetention(env, { retentionDays, maxDays }, 'a', T), (e: unknown) => e instanceof OriginalsRetentionError && e.problem === problem && e.field === field, `${retentionDays}/${maxDays}`);
		}
		assert.equal(JSON.parse(bucket.store.get(ORIGINALS_RETENTION_KEY)!).maxDays, 40);
	});

	it('an invalid stored document reads as the defaults', async () => {
		const bucket = new MemoryBucket();
		await bucket.put(ORIGINALS_RETENTION_KEY, JSON.stringify({ retentionDays: 3, maxDays: 900 }));
		const view = await readOriginalsRetentionView({ global_settings: bucket as never }, true, T);
		assert.deepEqual([view.retentionDays, view.maxDays, view.isDefault], [30, 90, true]);
	});

	it('the internal routes read and save it, and answer a refusal with its field', async () => {
		const bucket = new MemoryBucket();
		const app = createMediaInternalRouter();
		const env = { global_settings: bucket };
		const get = (await (await app.request('/originals-retention', {}, env as never)).json()) as { result: { maxDays: number } };
		assert.equal(get.result.maxDays, 90);
		const put = (body: unknown) => app.request('/originals-retention', { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, env as never);
		const ok = await put({ retentionDays: 10, maxDays: 30, actorId: 'super-1' });
		assert.equal(ok.status, 200);
		const bad = await put({ retentionDays: 40, maxDays: 30, actorId: 'super-1' });
		assert.equal(bad.status, 400);
		const refusal = (await bad.json()) as { success: boolean; code: string; reason: string; field: string };
		assert.deepEqual({ success: refusal.success, code: refusal.code, reason: refusal.reason, field: refusal.field }, { success: false, code: 'invalid_request', reason: 'max_below_retention', field: 'maxDays' });
	});
});

describe('the daily sweep uses it', () => {
	beforeEach(() => clearOriginalsRetentionCache());

	async function seed() {
		const env = { MEDIA_ORIGINALS: new MemoryBucket(), SEARCH_DB: new SqliteD1(), global_settings: new MemoryBucket(), videos: new MemoryBucket() };
		// "ready": uploaded 40 days ago, R2 rendition ready. "stuck": 50 days ago, never transcoded.
		for (const [id, age] of [['ready', 40], ['stuck', 50]] as const) {
			await env.MEDIA_ORIGINALS.put(originalManifestKey(id), '{}');
			await env.SEARCH_DB.prepare('INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at) VALUES (?1, ?2, 10, 1, ?3)').bind(id, 'u', new Date(T - age * DAY).toISOString()).run();
		}
		const now = new Date(T).toISOString();
		await env.SEARCH_DB.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at) VALUES ('ready', 'j', 'ready', 'public', ?1, ?1)").bind(now).run();
		return env;
	}
	const kept = (env: { MEDIA_ORIGINALS: MemoryBucket }) => ['ready', 'stuck'].filter((id) => env.MEDIA_ORIGINALS.store.has(originalManifestKey(id)));

	it('by default (30 / 90): the ready original goes, the stuck one stays', async () => {
		const env = await seed();
		assert.deepEqual(await sweepOriginals(env as never, T), { deleted: 1 });
		assert.deepEqual(kept(env), ['stuck']);
	});

	it('60 / 90: both stay', async () => {
		const env = await seed();
		await saveOriginalsRetention(env as never, { retentionDays: 60, maxDays: 90 }, 'super-1', T);
		assert.deepEqual(await sweepOriginals(env as never, T), { deleted: 0 });
		assert.deepEqual(kept(env), ['ready', 'stuck']);
	});

	it('7 / 45: both go (the stuck one is past the maximum)', async () => {
		const env = await seed();
		await saveOriginalsRetention(env as never, { retentionDays: 7, maxDays: 45 }, 'super-1', T);
		assert.deepEqual(await sweepOriginals(env as never, T), { deleted: 2 });
		assert.deepEqual(kept(env), []);
	});
});

describe('the sweep pages through due originals (#2436 B4)', () => {
	beforeEach(() => clearOriginalsRetentionCache());

	type Row = { id: string; age: number; ready?: boolean; deleted?: boolean; keep?: boolean };
	async function seedRows(rows: Row[], at?: Record<string, string>) {
		const env = { MEDIA_ORIGINALS: new MemoryBucket(), SEARCH_DB: new SqliteD1(), global_settings: new MemoryBucket(), videos: new MemoryBucket() };
		const now = new Date(T).toISOString();
		for (const r of rows) {
			await env.MEDIA_ORIGINALS.put(originalManifestKey(r.id), '{}');
			await env.SEARCH_DB.prepare('INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at, deleted_at, keep) VALUES (?1, ?2, 10, 1, ?3, ?4, ?5)')
				.bind(r.id, 'u', at?.[r.id] ?? new Date(T - r.age * DAY).toISOString(), r.deleted ? now : null, r.keep ? 'sole_copy' : null)
				.run();
			if (r.ready) await env.SEARCH_DB.prepare("INSERT INTO media_jobs (video_id, job_id, status, access, queued_at, updated_at) VALUES (?1, ?2, 'ready', 'public', ?3, ?3)").bind(r.id, `j-${r.id}`, now).run();
		}
		return env;
	}
	const present = (env: { MEDIA_ORIGINALS: MemoryBucket }, ids: string[]) => ids.filter((id) => env.MEDIA_ORIGINALS.store.has(originalManifestKey(id)));

	it('takes only rows past the retention with a ready rendition, or past the maximum; never closed or marked rows', async () => {
		const rows: Row[] = [
			{ id: 'ready-old', age: 40, ready: true },
			{ id: 'ready-young', age: 10, ready: true },
			{ id: 'stuck-mid', age: 50 },
			{ id: 'stuck-old', age: 100 },
			{ id: 'closed', age: 100, deleted: true },
			{ id: 'marked', age: 100, keep: true },
		];
		const env = await seedRows(rows);
		const window = await originalsSweepWindow(env as never, T);
		const page = await sweepOriginalsPage(env as never, window, null);
		assert.deepEqual(page, { deleted: 2, kept: 0, failed: 0, next: null });
		assert.deepEqual(present(env, rows.map((r) => r.id)), ['ready-young', 'stuck-mid', 'closed', 'marked']);
	});

	it('walks in (completed_at, video_id) order with a cursor, past rows it kept or could not delete, ties included', async () => {
		const same = new Date(T - 100 * DAY).toISOString();
		const ids = ['a', 'b', 'c', 'd', 'e'];
		const env = await seedRows(ids.map((id) => ({ id, age: 100 })), { a: same, b: same, c: same });
		await env.videos.put('b', JSON.stringify({ id: 'b', media: initialMedia(['r2'], { videoId: 'b' }) })); // R2 alone holds it: kept, marked
		const videosGet = env.videos.get.bind(env.videos);
		env.videos.get = (async (key: string) => {
			if (key === 'd') throw new Error('bucket down');
			return videosGet(key);
		}) as never;
		const window = await originalsSweepWindow(env as never, T);
		const seen: Array<{ deleted: number; kept: number; failed: number; next: unknown }> = [];
		let after = null as { at: string; id: string } | null;
		for (let i = 0; i < 10; i++) {
			const step = await sweepOriginalsPage(env as never, window, after, 2);
			seen.push(step);
			if (!step.next) break;
			after = step.next;
		}
		assert.deepEqual(seen.map((s) => s.next), [{ at: same, id: 'b' }, { at: new Date(T - 100 * DAY).toISOString(), id: 'd' }, null]);
		assert.deepEqual(seen.reduce((t, s) => [t[0] + s.deleted, t[1] + s.kept, t[2] + s.failed], [0, 0, 0]), [3, 1, 1]);
		assert.deepEqual(present(env, ids), ['b', 'd']);
		const marked = await env.SEARCH_DB.prepare('SELECT keep FROM media_originals WHERE video_id = ?1').bind('b').first<{ keep: string }>();
		assert.equal(marked?.keep, 'sole_copy');
	});

	it('a video refused as too long is no sole copy: its original is not marked and goes at the maximum (#2436 S1)', async () => {
		const env = await seedRows([{ id: 'refused-old', age: 100 }, { id: 'refused-young', age: 50 }, { id: 'r2-alone', age: 100 }]);
		// R2 alone would hold them (no usable Bunny copy), but the refusal means nothing plays them
		const issue = { kind: 'encode_failed', reason: 'too long', at: new Date(T).toISOString(), code: 'too_long' };
		for (const id of ['refused-old', 'refused-young']) {
			await env.videos.put(id, JSON.stringify({ id, uploadStatus: 'failed', processingIssue: issue, media: initialMedia(['r2'], { videoId: id }) }));
		}
		await env.videos.put('r2-alone', JSON.stringify({ id: 'r2-alone', media: initialMedia(['r2'], { videoId: 'r2-alone' }) }));
		const page = await sweepOriginalsPage(env as never, await originalsSweepWindow(env as never, T), null);
		assert.deepEqual([page.deleted, page.kept, page.failed], [1, 1, 0]);
		assert.deepEqual(present(env, ['refused-old', 'refused-young', 'r2-alone']), ['refused-young', 'r2-alone'], 'kept until the maximum, then swept');
		const keep = async (id: string) => (await env.SEARCH_DB.prepare('SELECT keep FROM media_originals WHERE video_id = ?1').bind(id).first<{ keep: string | null }>())?.keep ?? null;
		assert.equal(await keep('refused-old'), null, 'never marked sole_copy');
		assert.equal(await keep('r2-alone'), 'sole_copy');
	});

	it('reads idx_media_originals_sweep with no sort (EXPLAIN QUERY PLAN)', async () => {
		const env = await seedRows([{ id: 'a', age: 100 }, { id: 'b', age: 40, ready: true }]);
		env.SEARCH_DB.trace = [];
		await sweepOriginalsPage(env as never, await originalsSweepWindow(env as never, T), { at: new Date(T - 200 * DAY).toISOString(), id: '' });
		const query = env.SEARCH_DB.trace.find((q) => q.sql.includes('INDEXED BY idx_media_originals_sweep'))!;
		assert.ok(query, 'the page query ran');
		const plan = env.SEARCH_DB.plan(query).join('\n');
		assert.match(plan, /SEARCH o USING INDEX idx_media_originals_sweep \(completed_at>\? AND completed_at<\?\)/);
		assert.doesNotMatch(plan, /TEMP B-TREE/);
	});

	it('stops when the setting cannot be read: never the defaults, and the failure is not cached', async () => {
		const env = await seedRows([{ id: 'ready-old', age: 40, ready: true }, { id: 'stuck-old', age: 100 }]);
		await env.global_settings.put(ORIGINALS_RETENTION_KEY, JSON.stringify({ retentionDays: 60, maxDays: 90, updatedAt: null, updatedBy: null }));
		const get = env.global_settings.get.bind(env.global_settings);
		let down = true;
		env.global_settings.get = (async (key: string) => {
			if (down) throw new Error('R2 down');
			return get(key);
		}) as never;
		await assert.rejects(sweepOriginals(env as never, T), /originals retention setting/);
		await assert.rejects(originalsSweepWindow(env as never, T), /originals retention setting/);
		assert.deepEqual(present(env, ['ready-old', 'stuck-old']), ['ready-old', 'stuck-old']);
		down = false;
		const view = await readOriginalsRetentionView(env as never, false, T);
		assert.deepEqual([view.retentionDays, view.isDefault], [60, false], 'the failed read left nothing cached');
		assert.deepEqual(await sweepOriginals(env as never, T), { deleted: 1 });
		assert.deepEqual(present(env, ['ready-old', 'stuck-old']), ['ready-old']);
	});

	it('refuses to run without the videos binding (it could not tell a sole copy)', async () => {
		const env = await seedRows([{ id: 'stuck-old', age: 100 }]);
		const { videos: _unbound, ...rest } = env;
		await assert.rejects(sweepOriginalsPage(rest as never, await originalsSweepWindow(env as never, T), null), /videos is not bound/);
		assert.deepEqual(present(env, ['stuck-old']), ['stuck-old']);
	});
});

describe('the sweep as an admin job (#2436 B4)', () => {
	beforeEach(() => clearOriginalsRetentionCache());

	const makeEnv = () => ({ MEDIA_ORIGINALS: new MemoryBucket(), SEARCH_DB: new SqliteD1(), global_settings: new MemoryBucket(), videos: new MemoryBucket(), ADMIN_JOBS_QUEUE: new JobsQueue() });

	it('the cron queues one pass at a time, and none without the bucket or the queue', async () => {
		const env = makeEnv();
		const first = await startOriginalsSweep(env as never);
		assert.ok(first);
		assert.deepEqual([first.kind, first.targetKind, first.targetId, first.actorId], [ORIGINALS_SWEEP_JOB, 'video', ORIGINALS_SWEEP_TARGET, 'system']);
		const again = await startOriginalsSweep(env as never);
		assert.equal(again?.id, first.id);
		assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 1);
		await env.SEARCH_DB.prepare("UPDATE admin_jobs SET status = 'succeeded' WHERE id = ?1").bind(first.id).run();
		const next = await startOriginalsSweep(env as never);
		assert.notEqual(next?.id, first.id);
		assert.equal(await startOriginalsSweep({ ...env, MEDIA_ORIGINALS: undefined } as never), null);
		assert.equal(await startOriginalsSweep({ ...env, ADMIN_JOBS_QUEUE: undefined } as never), null);
	});

	it('steps a page at a time from the cursor, keeps the first window, and sums the totals', async () => {
		const env = makeEnv();
		const count = ORIGINALS_SWEEP_PAGE + 3;
		for (let i = 0; i < count; i++) {
			const id = `v${String(i).padStart(4, '0')}`;
			await env.MEDIA_ORIGINALS.put(originalManifestKey(id), '{}');
			await env.SEARCH_DB.prepare('INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at) VALUES (?1, ?2, 10, 1, ?3)').bind(id, 'u', new Date(T - 100 * DAY - i * 1000).toISOString()).run();
		}
		const first = await runOriginalsSweepStep(env as never, { params: {} }, T);
		assert.equal(first.done, false);
		const params = (first as { params: Record<string, unknown> }).params as { window: { keepUntil: string; maxUntil: string }; after: unknown; deleted: number; pages: number };
		assert.deepEqual(params.window, { keepUntil: new Date(T - 30 * DAY).toISOString(), maxUntil: new Date(T - 90 * DAY).toISOString() });
		assert.deepEqual([params.deleted, params.pages], [ORIGINALS_SWEEP_PAGE, 1]);
		assert.ok(params.after);
		// A setting changed between steps does not move this pass's window
		await saveOriginalsRetention(env as never, { retentionDays: 90, maxDays: 90 }, 'super-1', T);
		const last = await runOriginalsSweepStep(env as never, { params }, T + DAY);
		assert.equal(last.done, true);
		assert.deepEqual((last as { result: Record<string, unknown> }).result, { deleted: count, kept: 0, failed: 0, pages: 2, keepUntil: params.window.keepUntil, maxUntil: params.window.maxUntil });
		assert.equal(env.MEDIA_ORIGINALS.store.size, 0);
	});

	it('a step throws (the job retries) when the setting cannot be read', async () => {
		const env = makeEnv();
		env.global_settings.get = (async () => {
			throw new Error('R2 down');
		}) as never;
		await assert.rejects(runOriginalsSweepStep(env as never, { params: {} }, T), /originals retention setting/);
	});

	it('runs through the admin-jobs queue to the end: one delivery per page, then succeeded', async () => {
		const env = makeEnv();
		for (let i = 0; i < 3; i++) {
			await env.MEDIA_ORIGINALS.put(originalManifestKey(`v${i}`), '{}');
			await env.SEARCH_DB.prepare('INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at) VALUES (?1, ?2, 10, 1, ?3)').bind(`v${i}`, 'u', new Date(Date.now() - 100 * DAY).toISOString()).run();
		}
		const job = await startOriginalsSweep(env as never);
		for (let guard = 0; env.ADMIN_JOBS_QUEUE.sent.length && guard < 10; guard++) {
			const { body } = env.ADMIN_JOBS_QUEUE.sent.shift()!;
			const msg: JobMessage = { body, attempts: 1, ack: () => {}, retry: () => {} };
			await handleAdminJobBatch({ messages: [msg] }, env as never, ADMIN_JOB_HANDLERS);
		}
		const done = await getJob(env as never, job!.id);
		assert.equal(done?.status, 'succeeded');
		assert.equal((done?.result as { deleted?: number } | null)?.deleted, 3);
		assert.equal(env.MEDIA_ORIGINALS.store.size, 0);
	});
});
