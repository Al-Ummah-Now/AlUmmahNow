/**
 * The Features page switch `videoCategories`: off, viewers get no categories (Home rows, Explore, suggestions,
 * the list the apps read) and everything else goes on: Studio's list, uploads and edits, search by an old link,
 * the stored category. On again, all of it is back. Real endpoints over the search migrations (node:sqlite).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VIDEO_CATEGORIES, resetVideoCategories, syncSearchDocument, writeFeatureSwitch } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { DiscoveryHome } from '../src/endpoints/discovery/home';
import { SearchSuggestionsGet } from '../src/endpoints/discovery/discovery';
import { ExploreGet } from '../src/endpoints/search/exploreGet';
import { CategoryVideosSection } from '../src/endpoints/sections/by-category';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { handleListCategories } from '../src/lib/categories';
import { forgetFeatureCaches } from '../src/lib/features';
import { resetHomeCacheForTests, serveDiscoveryHome } from '../src/lib/ranking/homeCache';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { slotPinStatuses } from '../src/lib/ranking/pinStatus';
import { viewerCategoriesOn } from '../src/lib/viewer-categories';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const CATEGORY = 'fiqh';
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };

/** The colo's edge cache: it stays through a change of the switch, as in production. */
function edgeCacheMock() {
	const stored = new Map<string, Response>();
	const key = (r: RequestInfo | URL) => (r instanceof Request ? r.url : String(r));
	return {
		stored,
		match: async (r: RequestInfo | URL) => stored.get(key(r))?.clone(),
		put: async (r: RequestInfo | URL, res: Response) => void stored.set(key(r), res),
		delete: async (r: RequestInfo | URL) => stored.delete(key(r)),
	};
}

async function site() {
	const db = new SqliteD1();
	const videos: Record<string, any> = {};
	for (let i = 0; i < 24; i++) {
		const v: any = videoFixture({
			id: `v${i}`, title: `Lesson ${i}`, userId: 'owner', channelId: `ch${i % 4}`, category: CATEGORY, categorySource: 'uploader',
			thumbnailUrl: `https://img.test/${i}.jpg`, duration: 600 + i, isPublic: true, uploadStatus: 'ready',
			dateCreated: new Date(Date.now() - i * 60_000).toISOString(),
		});
		videos[v.id] = v;
		await syncSearchDocument(db as never, 'video', v.id, v, { version: 1 });
	}
	db.db.exec("INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES ('featured', 1, 0, 0), ('new', 2, 1, 0), ('trending', 3, 0, 0), ('popular', 4, 0, 0), ('categories', 5, 1, 0)");
	const bucket = new MemoryBucket(videos);
	const env = {
		SEARCH_DB: db, NOTIFICATIONS_DB: createSqliteD1(), videos: bucket, channels: new MemoryBucket(), profiles: new MemoryBucket(),
		watch_history: new MemoryBucket(), global_settings: new MemoryBucket(), MODERATION_QUEUE: new MemoryQueue(), queue: new MemoryQueue(),
	} as any;
	await runDiscoveryRank(env, Date.now());
	resetHomeCacheForTests();
	let version = 0;
	/** The admin flips the switch; the 30 s memo of this isolate has passed, the edge cache has not. */
	const flip = async (enabled: boolean) => {
		await writeFeatureSwitch(env, { key: 'videoCategories', enabled, expectedVersion: version++, actorId: 'usr_admin1', currentStored: true });
		forgetFeatureCaches();
	};
	return { db, env, bucket, flip };
}

const app = buildApp((r: any) => {
	r.get('/api/discovery/home', DiscoveryHome);
	r.get('/api/explore', ExploreGet);
	r.get('/api/search/suggestions', SearchSuggestionsGet);
	r.get('/api/sections/by-category/:category', CategoryVideosSection);
	r.get('/api/categories', handleListCategories);
	r.put('/api/videos/:id', VideoUpdate);
}, { userId: 'owner' });
async function get(env: unknown, path: string): Promise<{ body: any; maxAge: number }> {
	const res = await app.request(path, {}, env as never, ctx as never);
	assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
	return { body: await res.json(), maxAge: Number(/max-age=(\d+)/.exec(res.headers.get('Cache-Control') ?? '')?.[1] ?? 0) };
}
const homeKeys = async (env: unknown, language: string) =>
	[...new Set((await get(env, `/api/discovery/home?limit=12&language=${language}`)).body.data.rails.map((r: any) => r.key))];

const realCaches = (globalThis as any).caches;
let edge: ReturnType<typeof edgeCacheMock>;
beforeEach(() => {
	edge = edgeCacheMock();
	(globalThis as any).caches = { default: edge };
	forgetFeatureCaches();
	resetHomeCacheForTests();
});
afterEach(() => {
	(globalThis as any).caches = realCaches;
	forgetFeatureCaches();
	resetHomeCacheForTests();
	resetVideoCategories();
});

describe('categories hidden from viewers', () => {
	for (const language of ['en', 'ar']) {
		it(`Home: the category rows go and come back, past what the edge keeps (${language})`, async () => {
			const { env, flip } = await site();
			assert.deepEqual(await homeKeys(env, language), ['new', 'categories']);
			await flip(false);
			assert.deepEqual(await homeKeys(env, language), ['new']);
			await flip(true);
			assert.deepEqual(await homeKeys(env, language), ['new', 'categories']);
		});
	}

	it('Explore: no tiles while off, the rest of the page as before', async () => {
		const { env, flip } = await site();
		const on = (await get(env, '/api/explore')).body;
		assert.deepEqual(on.categories.map((c: any) => c.value), [CATEGORY]);
		await flip(false);
		const off = (await get(env, '/api/explore')).body;
		assert.deepEqual(off, { ...on, categories: [] });
		await flip(true);
		assert.deepEqual((await get(env, '/api/explore')).body, on);
	});

	it('suggestions: no category while off, in English and Arabic; asked for categories only, none instead of the default kinds', async () => {
		const { env, flip } = await site();
		const types = async (q: string, kinds = '') => (await get(env, `/api/search/suggestions?q=${encodeURIComponent(q)}${kinds}`)).body.map((s: any) => s.type);
		for (const q of ['fiqh', 'الفقه']) assert.ok((await types(q)).includes('category'), q);
		await flip(false);
		for (const q of ['fiqh', 'الفقه']) assert.ok(!(await types(q)).includes('category'), q);
		assert.deepEqual(await types('lesson', '&types=category'), []);
		assert.ok((await types('lesson')).includes('video'), 'the others still come');
		await flip(true);
		assert.ok((await types('fiqh')).includes('category'));
	});

	it('GET /api/categories: empty for viewers while off; ?list=all, which Studio reads, is always whole', async () => {
		const { env, flip } = await site();
		const read = async () => {
			const [viewers, all] = [(await get(env, '/api/categories')).body.result, (await get(env, '/api/categories?list=all')).body.result];
			return { viewers: viewers.categories.length, all: all.categories.length, hidden: [viewers.hidden, all.hidden] };
		};
		const shown = { viewers: VIDEO_CATEGORIES.length, all: VIDEO_CATEGORIES.length, hidden: [false, false] };
		assert.deepEqual(await read(), shown);
		await flip(false);
		assert.deepEqual(await read(), { viewers: 0, all: VIDEO_CATEGORIES.length, hidden: [true, true] });
		await flip(true);
		assert.deepEqual(await read(), shown);
	});

	it('browsers and apps keep every answer 30 s at most, so with the 30 s of the switch a change shows within a minute', async () => {
		const { env, flip } = await site();
		for (const on of [true, false]) {
			if (!on) await flip(false);
			for (const path of ['/api/categories', '/api/categories?list=all', '/api/explore', '/api/discovery/home?limit=12&language=en', '/api/search/suggestions?q=fiqh', '/api/search/suggestions?q=x&types=category']) {
				// Twice: the second one can come from the edge
				for (let i = 0; i < 2; i++) assert.ok((await get(env, path)).maxAge <= 30, `${path} (${on ? 'on' : 'off'})`);
			}
		}
	});

	it('videos keep their category, edits still set one, and the videos of a category still open', async () => {
		const { env, bucket, flip } = await site();
		await flip(false);
		const put = (body: unknown) => app.request('/api/videos/v1', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env);
		assert.equal((await put({ title: 'Renamed' })).status, 200);
		assert.equal(bucket.read('v1').category, CATEGORY);
		assert.equal((await put({ category: 'aqeedah' })).status, 200);
		assert.equal(bucket.read('v1').category, 'aqeedah');
		assert.ok((await get(env, `/api/sections/by-category/${CATEGORY}`)).body.data.length > 0);
	});

	it('a pin in a category row says the row is not on Home while off', async () => {
		const { db, env, flip } = await site();
		const at = Date.now() - 60_000;
		db.db.prepare("INSERT INTO discovery_pins (id, rail, kind, target_id, position, starts_at, created_by, created_at, updated_by, updated_at) VALUES ('p1', ?, 'video', 'v8', 2, NULL, 'admin', ?, 'admin', ?)").run(`category:${CATEGORY}`, at, at);
		await runDiscoveryRank(env, Date.now());
		const status = async () => {
			resetHomeCacheForTests();
			return (await slotPinStatuses(env, Date.now() + 600_000, { active: false, finished: [] })).find((s) => s.pinId === 'p1')!;
		};
		assert.equal((await status()).slots?.en, 2);
		await flip(false);
		assert.equal((await status()).reason, 'rail_off_home');
	});

	it('the switches cannot be read: the last known value stays', async () => {
		const { env, flip } = await site();
		await flip(false);
		assert.equal(await viewerCategoriesOn(env), false);
		forgetFeatureCaches();
		const broken = { SEARCH_DB: { prepare() { throw new Error('D1 down'); } } };
		assert.equal(await viewerCategoriesOn(broken), false);
	});

	it('a new isolate that cannot read the switch shows categories, and nothing of that is served once it can', async () => {
		const { env, flip } = await site();
		await flip(false);
		// Another isolate: a brand of its own in memory stands for one that has read nothing
		const cold = registerTestTenant(testTenant());
		try {
			const broken = { SEARCH_DB: { prepare() { throw new Error('D1 down'); } } };
			assert.equal(await runWithTenant('testbrand', () => viewerCategoriesOn(broken)), true);
		} finally {
			cold();
		}
		// What it leaves behind: the edge copy of Home with the category rows
		const seen = { requestUrl: 'http://localhost/api/discovery/home', language: 'en' as const, limit: 12, waitUntil: () => undefined };
		const wrong = await serveDiscoveryHome(env, { ...seen, categories: true });
		assert.ok(wrong.body.data.rails.some((r) => r.key === 'categories'));
		assert.ok([...edge.stored.keys()].some((key) => key.includes('discovery-home/en/12')));
		assert.deepEqual(await homeKeys(env, 'en'), ['new']);
		resetHomeCacheForTests();
		assert.deepEqual(await homeKeys(env, 'en'), ['new']);
	});
});
