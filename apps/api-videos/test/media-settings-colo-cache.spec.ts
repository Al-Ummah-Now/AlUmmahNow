/**
 * The provider settings and the health snapshot are the two global_settings objects GET /api/videos/:id
 * reads beside the video record. Each is kept 30 s per isolate, and a cold isolate still paid about
 * 1.2 s for them (slow-request report 2026-12-04: "r2:global_settings 2x 2372ms"). The colo's copy
 * (lib/edge-cache.ts) lets a cold isolate skip R2 when any isolate here read them within the TTL.
 * The copy is keyed on the API's own origin: qa, stage and production share one zone's cache.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MEDIA_SETTINGS } from '@al-ummah/shared-types';
import { clearHealthCache, HEALTH_KEY, HEALTH_TTL_SECONDS, readHealth, runHealthCheck } from '../src/lib/media/health';
import { readPlaybackInputs } from '../src/lib/media/playback';
import { clearMediaSettingsCache, readMediaSettings, saveMediaSettings, SETTINGS_KEY, SETTINGS_TTL_SECONDS } from '../src/lib/media/settings';
import { MemoryBucket } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const PROD = 'https://videos.api.alummahnow.net';
const QA = 'https://videos.api.qa.alummahnow.net';
const coloKey = (origin: string, key: string) => `${origin}/__edge-cache/media/${key}`;

/** What R2 holds: R2 first for every play, and R2 unhealthy in the last pass */
const STORED = { ...DEFAULT_MEDIA_SETTINGS, playback: { ...DEFAULT_MEDIA_SETTINGS.playback, strategy: 'priority', order: ['r2', 'bunny'], weights: { r2: 100, bunny: 0 } } };
const SNAPSHOT = {
	checkedAt: '2026-12-04T10:00:00.000Z',
	providers: { r2: { state: 'unhealthy', since: '2026-12-04T09:58:00.000Z', reason: 'probe failed', recentFailures: 0, probeFailures: 3, checkedAt: '2026-12-04T10:00:00.000Z' } },
};

class FakeCache {
	store = new Map<string, { body: string; cacheControl: string | null }>();
	async match(url: string) {
		const hit = this.store.get(url);
		return hit ? new Response(hit.body) : undefined;
	}
	async put(url: string, res: Response) {
		this.store.set(url, { body: await res.text(), cacheControl: res.headers.get('cache-control') });
	}
	async delete(url: string) {
		return this.store.delete(url);
	}
}

const g = globalThis as unknown as { caches?: { default: unknown } };
let saved: typeof g.caches;
let cache: FakeCache;

beforeEach(() => {
	clearMediaSettingsCache();
	clearHealthCache();
	cache = new FakeCache();
	saved = g.caches;
	g.caches = { default: cache };
});
afterEach(() => {
	g.caches = saved;
});

/** Another isolate of the same colo, with nothing in R2: any read would answer the defaults */
const freshIsolate = () => ({ global_settings: new MemoryBucket(), VIDEOS_API_URL: PROD });

describe('the settings and the health snapshot in the colo', () => {
	it('a cold isolate reads each object from R2 once and leaves a copy for the TTL', async () => {
		const bucket = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		const [settings, health] = await readPlaybackInputs({ global_settings: bucket, VIDEOS_API_URL: PROD } as never);
		assert.deepEqual(settings.playback.order, ['r2', 'bunny']);
		assert.equal(health?.providers.r2?.state, 'unhealthy');
		assert.equal(bucket.calls, 2, 'one read per object');
		assert.deepEqual([...cache.store.keys()].sort(), [coloKey(PROD, SETTINGS_KEY), coloKey(PROD, HEALTH_KEY)]);
		assert.ok([...cache.store.values()].every((entry) => entry.cacheControl === `public, max-age=${SETTINGS_TTL_SECONDS}`), 'both for the settings TTL');
		assert.equal(HEALTH_TTL_SECONDS, SETTINGS_TTL_SECONDS);
		assert.ok(SETTINGS_TTL_SECONDS <= 60, 'short: an admin change reaches other colos as fast as before');
	});

	it('the isolate keeps its copy; a fresh isolate of the colo reads none of R2', async () => {
		const bucket = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		const env = { global_settings: bucket, VIDEOS_API_URL: PROD };
		const first = await readPlaybackInputs(env as never);
		await readPlaybackInputs(env as never);
		assert.equal(bucket.calls, 2, 'the second read of the isolate is its own copy');
		clearMediaSettingsCache();
		clearHealthCache();
		const fresh = freshIsolate();
		assert.deepEqual(await readPlaybackInputs(fresh as never), first);
		assert.equal(fresh.global_settings.calls, 0, 'the colo answered');
	});

	it('a fresh read asks R2 and shares what it learns', async () => {
		const bucket = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		const env = { global_settings: bucket, VIDEOS_API_URL: PROD };
		await readPlaybackInputs(env as never);
		bucket.store.set(SETTINGS_KEY, JSON.stringify({ ...STORED, playback: { ...STORED.playback, order: ['bunny'] } }));
		bucket.store.set(HEALTH_KEY, JSON.stringify({ checkedAt: '2026-12-04T10:05:00.000Z', providers: {} }));
		assert.deepEqual((await readMediaSettings(env as never, true)).playback.order, ['bunny']);
		assert.equal((await readHealth(env as never, true))?.providers.r2, undefined);
		assert.equal(bucket.calls, 4, 'two fresh reads, none from the colo');
		clearMediaSettingsCache();
		clearHealthCache();
		const fresh = freshIsolate();
		assert.deepEqual((await readMediaSettings(fresh as never)).playback.order, ['bunny']);
		assert.equal((await readHealth(fresh as never))?.providers.r2, undefined);
		assert.equal(fresh.global_settings.calls, 0, 'the colo holds what the fresh reads learned');
	});

	it('saving the settings renews the copy at once', async () => {
		const env = { global_settings: new MemoryBucket({ [SETTINGS_KEY]: STORED }), VIDEOS_API_URL: PROD };
		await readMediaSettings(env as never);
		await saveMediaSettings(env as never, { ...DEFAULT_MEDIA_SETTINGS, playback: { ...DEFAULT_MEDIA_SETTINGS.playback, order: ['bunny', 'r2'] } }, 'admin-1');
		clearMediaSettingsCache();
		const fresh = freshIsolate();
		assert.deepEqual((await readMediaSettings(fresh as never)).playback.order, ['bunny', 'r2']);
		assert.equal(fresh.global_settings.calls, 0);
	});

	it('a health pass that stores a new snapshot renews its copy', async () => {
		const env = {
			global_settings: new MemoryBucket(),
			VIDEOS_API_URL: PROD,
			MEDIA: new MemoryBucket(),
			MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
			MEDIA_SIGN_KEY: 'sign-key',
			bunny_hostname: 'vz-cb79844a-c5d.b-cdn.net',
			SEARCH_DB: new SqliteD1(),
		};
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
		let snapshot;
		try {
			snapshot = await runHealthCheck(env as never, undefined, new Date('2026-12-04T10:00:00Z'), { force: true });
		} finally {
			globalThis.fetch = realFetch;
		}
		assert.equal(snapshot?.providers.bunny?.state, 'healthy');
		clearHealthCache();
		const fresh = freshIsolate();
		assert.deepEqual(await readHealth(fresh as never), snapshot);
		assert.equal(fresh.global_settings.calls, 0);
	});

	it('the copy is keyed on the API’s own origin: another environment’s entry is never read', async () => {
		await readPlaybackInputs({ global_settings: new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT }), VIDEOS_API_URL: PROD } as never);
		clearMediaSettingsCache();
		clearHealthCache();
		const qa = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		await readPlaybackInputs({ global_settings: qa, VIDEOS_API_URL: QA } as never);
		assert.equal(qa.calls, 2, 'qa reads its own R2');
		assert.equal(cache.store.has(coloKey(QA, SETTINGS_KEY)), true);
	});

	it('nothing is shared without the API’s origin (local, tests)', async () => {
		const bucket = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		assert.deepEqual((await readMediaSettings({ global_settings: bucket } as never)).playback.order, ['r2', 'bunny']);
		assert.equal((await readHealth({ global_settings: bucket } as never))?.providers.r2?.state, 'unhealthy');
		assert.equal(cache.store.size, 0);
	});

	it('a failing colo is a miss, never a failed read', async () => {
		g.caches = { default: {
			match: async () => { throw new Error('cache down'); },
			put: async () => { throw new Error('cache down'); },
			delete: async () => true,
		} };
		const bucket = new MemoryBucket({ [SETTINGS_KEY]: STORED, [HEALTH_KEY]: SNAPSHOT });
		const [settings, health] = await readPlaybackInputs({ global_settings: bucket, VIDEOS_API_URL: PROD } as never);
		assert.deepEqual(settings.playback.order, ['r2', 'bunny']);
		assert.equal(health?.providers.r2?.state, 'unhealthy');
		assert.equal(bucket.calls, 2);
	});
});
