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
import { sweepOriginals } from '../src/lib/media/originals';
import { createMediaInternalRouter } from '../src/endpoints/media/mediaInternal';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket } from './helpers';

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
