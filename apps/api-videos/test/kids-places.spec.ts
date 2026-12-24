/**
 * Places for kids list only the videos found suitable for young children; everywhere else lists the others as
 * before. Real endpoints over the search migrations (node:sqlite) and an in-memory bucket.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DISCOVERY_HOME_RAILS, decideKidsCheck, finishKidsRun, getKidsCheck, isMadeForKids, kidsCheckNeedsActionKey, ownershipCompleteKey, resetVideoCategories, setVideoCategories, startKidsRun, syncOwnership, syncSearchDocument, DEFAULT_VIDEO_CATEGORY_ENTRIES, type SearchDb } from '@al-ummah/shared-types';
import { KidsCheckAsk, KidsCheckGet } from '../src/endpoints/video/kidsCheck';
import { VideoUpdate } from '../src/endpoints/video/videoUpdate';
import { VideosList } from '../src/endpoints/video/videoList';
import { TrendingGet } from '../src/endpoints/discovery/discovery';
import { DiscoveryHome } from '../src/endpoints/discovery/home';
import { PopularVideosSection } from '../src/endpoints/sections/popular';
import { RecentVideosSection } from '../src/endpoints/sections/recent';
import { TrendingVideosSection } from '../src/endpoints/sections/trending';
import { CategoryVideosSection } from '../src/endpoints/sections/by-category';
import { handleListCategories } from '../src/lib/categories';
import { creatorKidsCheck, openMissedKidsChecks, sendKidsChecks } from '../src/lib/kidsChecks';
import { createKidsCheckInternalRouter } from '../src/endpoints/video/kidsCheckInternal';
import { videoListGeneration } from '../src/lib/videoListCache';
import { resetHomeCacheForTests } from '../src/lib/ranking/homeCache';
import { runDiscoveryRank } from '../src/lib/ranking/job';
import { categoryCounts, searchIndex } from '../src/lib/search/query';
import { repairObject } from '../src/lib/search/repairs';
import { withSearchSync } from '../src/lib/search/sync';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

const KIDS = 'islamic_kids';
const N = 16;
/** Even: found suitable. Odd: still being checked. */
const id = (i: number) => `kid${String(i).padStart(2, '0')}`;
const suitable = Array.from({ length: N }, (_, i) => i).filter((i) => i % 2 === 0).map(id);
const sorted = (list: Array<{ id: string }>) => list.map((v) => v.id).sort();

const kid = (i: number, over: Record<string, unknown> = {}) =>
	videoFixture({
		id: id(i), title: `Yusuf counts ${i}`, userId: 'owner', channelId: 'chan', category: KIDS, thumbnailUrl: `https://img.test/${i}.jpg`,
		duration: 200 + i, views: 100 + i, isPublic: true, uploadStatus: 'ready', dateCreated: new Date(Date.now() - i * 60_000).toISOString(), ...over,
	});

async function find(db: SqliteD1, videoId: string, state: 'suitable' | 'not_suitable') {
	const row = (await getKidsCheck(db as never, videoId))!;
	assert.ok(await decideKidsCheck(db as never, { videoId, contentKey: row.content_key, suitable: state === 'suitable', userId: 'admin' }));
}

async function library() {
	const db = new SqliteD1();
	const objects: Record<string, any> = {};
	const all = [...Array(N).keys()].map((i) => kid(i)).concat([...Array(N).keys()].map((i) => kid(i, { id: `other${i}`, category: 'fiqh' })));
	for (const v of all as any[]) {
		objects[v.id] = v;
		await syncSearchDocument(db as never, 'video', v.id, v, { version: 1 });
		await syncOwnership(db as never, 'video', v.id, v, Date.now(), 1);
	}
	for (const kind of ['video', 'channel'] as const) db.db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').run(ownershipCompleteKey(kind), '1', Date.now());
	for (const v of suitable) await find(db, v, 'suitable');
	const channels = new MemoryBucket({ chan: { id: 'chan', userId: 'owner', name: 'Channel' } });
	const env = { SEARCH_DB: db, NOTIFICATIONS_DB: createSqliteD1(), videos: new MemoryBucket(objects), channels } as any;
	return { db, env, search: db as unknown as SearchDb };
}

const routes = (r: any) => {
	r.get('/api/videos', VideosList);
	r.get('/api/trending', TrendingGet);
	r.get('/api/discovery/home', DiscoveryHome);
	r.get('/api/sections/popular', PopularVideosSection);
	r.get('/api/sections/recent', RecentVideosSection);
	r.get('/api/sections/trending', TrendingVideosSection);
	r.get('/api/sections/by-category/:category', CategoryVideosSection);
	r.get('/api/videos/:id/kids-check', KidsCheckGet);
	r.post('/api/videos/:id/kids-check/ask', KidsCheckAsk);
	r.put('/api/videos/:id', VideoUpdate);
};
const get = async (env: unknown, path: string, user: string | null = null) => {
	const res = await buildApp(routes, user ? { userId: user } : null).request(path, {}, env as never);
	assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
	return (await res.json()) as any;
};
const PLACES = [
	...['top', 'recent', 'popular', 'trending'].map((sort) => `/api/sections/by-category/${KIDS}?limit=50&sort=${sort}`),
	`/api/sections/popular?limit=50&category=${KIDS}`,
	`/api/sections/recent?limit=50&category=${KIDS}`,
	`/api/sections/trending?limit=50&category=${KIDS}`,
	`/api/trending?limit=50&category=${KIDS}`,
	`/api/videos?limit=50&category=${KIDS}`,
	`/api/videos?limit=50&category=${KIDS}&q=Yusuf`,
];

beforeEach(() => resetHomeCacheForTests());
afterEach(() => resetVideoCategories());

describe('places for kids', () => {
	it('before a ranking run and after one, every filtered list has the suitable videos only', async () => {
		const { env } = await library();
		for (const path of PLACES) assert.deepEqual(sorted((await get(env, path)).data), suitable, `before: ${path}`);
		await runDiscoveryRank(env, Date.now());
		for (const path of PLACES) {
			const ids = sorted((await get(env, path)).data);
			assert.ok(ids.length > 0 && ids.every((v) => suitable.includes(v)), `after: ${path}: ${ids}`);
		}
	});

	it('elsewhere the others are listed as before', async () => {
		const { env, search } = await library();
		const everywhere = sorted((await get(env, '/api/videos?limit=50')).data);
		assert.ok(everywhere.includes(id(1)));
		assert.ok(sorted((await get(env, '/api/sections/recent?limit=50')).data).includes(id(1)));
		assert.ok((await searchIndex(search, { type: 'video', q: 'Yusuf counts', limit: 50 }, { now: Date.now() })).results.some((r: any) => r.video?.id === id(1)));
		assert.equal((await get(env, '/api/videos?limit=50&category=fiqh')).data.length, N);
	});

	it('an edit takes a video off the ranked row at once, before the next ranking', async () => {
		const { env, db } = await library();
		await runDiscoveryRank(env, Date.now());
		const edited = { ...kid(0), title: 'A new title' };
		env.videos.store.set(id(0), JSON.stringify(edited));
		await syncSearchDocument(db as never, 'video', id(0), edited, { version: 2 });
		for (const path of PLACES) assert.ok(!sorted((await get(env, path)).data).includes(id(0)), path);
	});

	it('the home row of a kids category, from the shared snapshot too, and none when the index cannot say', async () => {
		const { env, db } = await library();
		env.global_settings = new MemoryBucket();
		// Category rows only: the others would show the same few videos first, and home never repeats them
		DISCOVERY_HOME_RAILS.forEach((rail, i) => db.db.prepare('INSERT INTO discovery_home_rails (rail, position, enabled, updated_at) VALUES (?, ?, ?, 0)').run(rail, i, rail === 'categories' ? 1 : 0));
		await runDiscoveryRank(env, Date.now());
		const row = async () => ((await get(env, '/api/discovery/home?limit=12&language=en')).data.rails as any[]).find((r) => r.category === KIDS);
		assert.deepEqual(sorted((await row()).data), suitable);
		resetHomeCacheForTests();
		await find(db, id(0), 'not_suitable');
		assert.deepEqual(sorted((await row()).data), suitable.slice(1), 'the snapshot still names it; the row does not');
		resetHomeCacheForTests();
		const batch = db.batch.bind(db);
		(db as any).batch = async () => { throw new Error('D1 down'); };
		assert.equal(await row(), undefined);
		(db as any).batch = batch;
	});

	it('search filters, Explore counts and transcripts count what the page shows', async () => {
		const { search } = await library();
		const found = await searchIndex(search, { type: 'video', category: KIDS, limit: 50 }, { now: Date.now() });
		assert.deepEqual(found.results.map((r: any) => r.video.id).sort(), suitable);
		const counts = await categoryCounts(search);
		assert.equal(counts.get(KIDS), suitable.length);
		assert.equal(counts.get('fiqh'), N);
	});

	it('without the index a kids category is empty, never a guess from the records', async () => {
		const { env } = await library();
		const bare = { videos: env.videos, channels: env.channels };
		for (const path of PLACES.filter((p) => !p.includes('q='))) assert.deepEqual((await get(bare, path)).data, [], path);
		assert.ok((await get(bare, '/api/sections/by-category/fiqh?limit=50')).data.length > 0);
	});

	it('the switch of another category works the same way, and the public list says which are for kids', async () => {
		const { env, db } = await library();
		db.db.prepare("UPDATE video_categories SET kids = 1 WHERE value = 'fiqh'").run();
		setVideoCategories(DEFAULT_VIDEO_CATEGORY_ENTRIES.map((c) => (c.value === 'fiqh' ? { ...c, kids: true } : c)));
		assert.equal(isMadeForKids({ category: 'fiqh' }), true);
		assert.deepEqual((await get(env, '/api/sections/by-category/fiqh?limit=50')).data, [], 'not checked yet: nothing shows until they are');
		resetVideoCategories();
		const list = (await (await handleListCategories({ env, req: {} } as never)).json()) as any;
		assert.deepEqual(list.result.categories.filter((c: any) => c.kids).map((c: any) => c.value).sort(), ['fiqh', KIDS]);
	});

	it('the category page reads an index, not the table', async () => {
		const { env, db } = await library();
		db.trace = [];
		await get(env, `/api/sections/by-category/${KIDS}?limit=12&sort=recent`);
		await get(env, `/api/videos?limit=12&category=${KIDS}`);
		await get(env, `/api/trending?limit=12&category=${KIDS}`);
		for (const q of db.trace.filter((t) => /search_videos|content_ownership|discovery_rail_items/.test(t.sql))) {
			for (const step of db.plan(q)) assert.doesNotMatch(step, /^SCAN (search_videos|content_ownership|k|v|d|r)\b/, `${q.sql}\n${step}`);
		}
	});
});

describe('after a refusal', () => {
	class Cache {
		entries = new Map<string, string>();
		match = async (url: string) => (this.entries.has(url) ? new Response(this.entries.get(url)) : undefined);
		put = async (url: string, response: Response) => void this.entries.set(url, await response.text());
	}
	beforeEach(() => void ((globalThis as any).caches = { default: new Cache() }));
	afterEach(() => void delete (globalThis as any).caches);
	const trending = (env: unknown, category: string) => buildApp(routes, null).request(`/api/trending?limit=50&category=${category}`, {}, env as never);

	it('admin-api’s call drops the cached lists, so it leaves them at once; a kids list is never kept longer than 30 seconds', async () => {
		const { env, db } = await library();
		await runDiscoveryRank(env, Date.now());
		const before = await trending(env, KIDS);
		assert.equal(before.headers.get('Cache-Control'), 'public, max-age=30');
		assert.equal((await trending(env, 'fiqh')).headers.get('Cache-Control'), 'public, max-age=120');
		const [first] = ((await before.json()) as any).data;
		await find(db, first.id, 'not_suitable');
		const generation = await videoListGeneration(env);
		assert.equal((await createKidsCheckInternalRouter().request('/changed', { method: 'POST' }, env)).status, 200);
		assert.notEqual(await videoListGeneration(env), generation);
		const after = await trending(env, KIDS);
		assert.equal(after.headers.get('X-Trending-Cache'), 'MISS');
		assert.ok(!((await after.json()) as any).data.some((v: any) => v.id === first.id));
	});
});

describe('the pictures the check looks at', () => {
	const pictures = async (video: Record<string, unknown>) => {
		const env = { videos: new MemoryBucket({ v: { id: 'v', ...video } }), MEDIA_PUBLIC_HOST: 'media.test', MEDIA_SIGN_KEY: 'key' };
		const res = await createKidsCheckInternalRouter().request('/v/pictures', {}, env as never);
		return ((await res.json()) as any).result as { thumbnail: string | null; stills: string[] };
	};
	const stored = { status: 'ready', access: 'priv', rev: '123456abcdef', result: { thumbnailChoices: [1, 2, 3, 4, 5].map((n) => `choice_${n}.jpg`) } };

	it('the stills every transcode stored, signed, without any new work; no thumbnail while there is none yet', async () => {
		const made = await pictures({ r2: stored, thumbnailUrl: 'https://images.test/a.jpg' });
		assert.equal(made.thumbnail, 'https://images.test/a.jpg');
		assert.equal(made.stills.length, 5);
		for (const url of made.stills) assert.match(url, /^https:\/\/media\.test\/priv\/f[^/]+\/v\//);
		assert.equal((await pictures({ r2: stored, thumbnailUrl: 'https://images.test/a.jpg', thumbnailPending: true })).thumbnail, null);
		assert.equal((await createKidsCheckInternalRouter().request('/none/pictures', {}, { videos: new MemoryBucket() } as never)).status, 404);
	});
});

describe('the pictures of an older Bunny video', () => {
	const guid = '0d6e7a1c-3b5f-4e8a-9c2d-1f4b6a8e0c3d';
	const env = (record: object) => ({ videos: new MemoryBucket({ [guid]: { id: guid, uploadStatus: 'ready', thumbnailUrl: 'https://images.test/a.jpg', ...record } }), 'bunny-stream-key': 'key', bunny_stream_library_id: '1', bunny_hostname: 'primary.b-cdn.net' });
	const ask = (e: object) => createKidsCheckInternalRouter().request(`/${guid}/pictures`, {}, e as never);
	const realFetch = globalThis.fetch;
	afterEach(() => void (globalThis.fetch = realFetch));

	it('asks Bunny once how many stills it made when the record does not say', async () => {
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => (asked.push(String(input)), Response.json({ guid, thumbnailCount: 3, status: 4 }))) as typeof fetch;
		const { stills } = ((await (await ask(env({}))).json()) as any).result;
		assert.deepEqual(stills, [1, 2, 3].map((n) => `https://primary.b-cdn.net/${guid}/thumbnail_${n}.jpg`));
		assert.equal(asked.length, 1);
	});

	it('is an error while Bunny does not answer, so the check is tried again', async () => {
		globalThis.fetch = (async () => new Response('down', { status: 503 })) as typeof fetch;
		assert.equal((await ask(env({}))).status, 500);
	});
});

describe('the pictures of the admin’s list', () => {
	const [legacy, copy] = ['0d6e7a1c-3b5f-4e8a-9c2d-1f4b6a8e0c3d', '443418c1-dc70-43d9-944d-5388ab7dc4c3'];
	const bunny = (guid: string) => `https://primary.b-cdn.net/${guid}/thumbnail.jpg`;
	const ask = async (items: unknown) => {
		const db = new SqliteD1();
		db.db.prepare("INSERT INTO media_provider_refs (provider, ref, video_id, created_at) VALUES ('bunny', ?, 'new-video', 'x')").run(copy);
		const env = { SEARCH_DB: db, BUNNY_SIGN_URLS: 'true', 'bunny-stream-key': 'key', bunny_stream_library_id: '1', bunny_hostname: 'primary.b-cdn.net', BUNNY_TOKEN_KEY: 'secret' };
		return createKidsCheckInternalRouter().request('/thumbnails', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }) }, env as never);
	};

	it('Bunny’s get the token without which Bunny refuses them, also when Bunny knows the video by another id', async () => {
		const res = await ask([{ id: legacy, thumbnailUrl: bunny(legacy) }, { id: 'new-video', thumbnailUrl: bunny(copy) }, { id: 'r2', thumbnailUrl: 'https://media.test/pub/a.jpg' }]);
		const [first, second, third] = ((await res.json()) as any).result;
		for (const [item, guid] of [[first, legacy], [second, copy]]) {
			assert.ok(item.thumbnailUrl.startsWith(`${bunny(guid)}?token=`), item.thumbnailUrl);
			assert.match(item.thumbnailUrl, /&expires=\d+$/);
		}
		assert.deepEqual([first.id, second.id, third], [legacy, 'new-video', { id: 'r2', thumbnailUrl: 'https://media.test/pub/a.jpg' }]);
	});

	it('signs no picture of another video, and refuses what is not a list of pictures', async () => {
		const [other] = ((await (await ask([{ id: 'r2', thumbnailUrl: bunny(legacy) }])).json()) as any).result;
		assert.equal(other.thumbnailUrl, bunny(legacy));
		for (const bad of [undefined, 'x', [{ id: 'a' }], Array(201).fill({ id: 'a', thumbnailUrl: 'https://media.test/a.jpg' })]) assert.equal((await ask(bad)).status, 400);
	});
});

describe('a creator’s own video', () => {
	const ask = (env: unknown, videoId: string, user: string | null) => buildApp(routes, user ? { userId: user } : null).request(`/api/videos/${videoId}/kids-check/ask`, { method: 'POST' }, env as never);

	it('says checking, shown or not shown with reasons in both languages; nothing about how the check is run', async () => {
		const { env, db } = await library();
		assert.equal((await get(env, `/api/videos/${id(1)}/kids-check`, 'owner')).result.state, 'checking');
		assert.equal((await get(env, `/api/videos/${id(0)}/kids-check`, 'owner')).result.state, 'shown');
		assert.equal((await get(env, '/api/videos/other1/kids-check', 'owner')).result.state, 'none');
		const row = (await getKidsCheck(db as never, id(1)))!;
		const now = Date.now();
		assert.ok(await startKidsRun(db as never, { videoId: id(1), runId: 'r', contentKey: row.content_key, version: 1, attempt: 1, log: [], now }));
		assert.ok(await finishKidsRun(db as never, { videoId: id(1), runId: 'r', contentKey: row.content_key }, {
			state: 'not_suitable', model: 'm', log: [],
			reasons: [{ code: 'violence', level: 'clear', source: 'transcript', quote: 'the sword fell', atMs: 61_500 }, { code: 'instructions', level: 'possible' }] as never,
			checked: { text: true, picture: true, transcript: true, frames: 0 },
		}, now));
		const seen = (await get(env, `/api/videos/${id(1)}/kids-check`, 'owner')).result;
		assert.equal(seen.state, 'not_shown');
		assert.equal(seen.kidsCategory, true);
		assert.deepEqual(seen.reasons.map((r: any) => [r.code, r.quote, r.at]), [['violence', 'the sword fell', 61]], 'what only staff need is left out');
		assert.ok(seen.reasons[0].text.en && /[\u0600-\u06FF]/.test(seen.reasons[0].text.ar));
		assert.doesNotMatch(JSON.stringify(seen), /budget|cap|model|attempt|neuron/i);
	});

	it('says a person will watch it once the check has ended without an answer, never that it is still being checked', async () => {
		const at = (over: object) => creatorKidsCheck({ category: KIDS }, { active: 1, state: 'needs_person', asked_at: null, needs_decision: 1, safety_hold: 0, reasons_json: null, ...over } as never);
		const person = { state: 'with_person', kidsCategory: true, reasons: [], canAskAgain: false, asked: false };
		assert.deepEqual(at({ reasons_json: JSON.stringify([{ code: 'unreadable_answer', level: 'possible' }]) }), person);
		assert.deepEqual(at({ state: 'failed' }), person, 'which of the two is not said');
		assert.deepEqual(at({ safety_hold: 1, reasons_json: JSON.stringify([{ code: 'child_safety', level: 'possible' }]) }), person, 'a child safety report shows in nothing');
		assert.equal(at({ state: 'waiting' }).state, 'checking');
		const { env, db } = await library();
		db.db.exec(`UPDATE kids_checks SET state = 'needs_person' WHERE video_id = '${id(1)}'`);
		assert.equal((await get(env, `/api/videos/${id(1)}/kids-check`, 'owner')).result.state, 'with_person');
	});

	it('deleting a video whose check failed closes its item on the Errors page', async () => {
		const { env, db } = await library();
		db.db.exec(`UPDATE kids_checks SET state = 'failed' WHERE video_id IN ('${id(1)}', '${id(3)}')`);
		const closed: string[] = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			closed.push(...(JSON.parse(String(init.body)).resolved ?? []).map((r: { key: string }) => r.key));
			return new Response('{}');
		}) as never;
		try {
			const pending: Promise<unknown>[] = [];
			const wired = withSearchSync({ ...env, queue: new MemoryQueue(), ERRORS_INGEST_URL: 'https://errors.test', INTERNAL_API_KEY: 'k' }, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never) as any;
			await wired.videos.delete(id(1));
			await wired.videos.delete(id(5));
			for (let i = 0; i < 5; i++) await Promise.all(pending);
			assert.equal(await getKidsCheck(db as never, id(1)), null);
			assert.deepEqual(closed, [kidsCheckNeedsActionKey(id(1))]);
			// The write to the index was lost and the repair job does it
			closed.length = 0;
			await env.videos.delete(id(3));
			await repairObject(Object.assign(env, { ERRORS_INGEST_URL: 'https://errors.test', INTERNAL_API_KEY: 'k' }), { entity: 'video', id: id(3), key: id(3) });
			await new Promise((done) => setTimeout(done, 5));
			assert.deepEqual(closed, [kidsCheckNeedsActionKey(id(3))]);
			// Indexed last by a Worker from before the kids check, then deleted: the sweep finds it gone
			closed.length = 0;
			db.db.exec(`UPDATE kids_checks SET state = 'failed' WHERE video_id = '${id(7)}'; UPDATE search_videos SET kids = 0 WHERE id = '${id(7)}'`);
			await env.videos.delete(id(7));
			assert.equal(await openMissedKidsChecks(env), 1);
			await new Promise((done) => setTimeout(done, 5));
			assert.deepEqual(closed, [kidsCheckNeedsActionKey(id(7))]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('another look: only the video’s editors, only once, and it decides nothing', async () => {
		const { env, db } = await library();
		await find(db, id(1), 'not_suitable');
		assert.equal((await ask(env, id(1), 'someone')).status, 404);
		assert.ok([401, 403].includes((await ask(env, id(1), null)).status));
		assert.equal((await ask(env, id(3), 'owner')).status, 409, 'still being checked');
		const res = await ask(env, id(1), 'owner');
		assert.equal(res.status, 200);
		assert.deepEqual([((await res.json()) as any).result].map((r) => [r.state, r.asked, r.canAskAgain]), [['not_shown', true, false]]);
		assert.equal((await ask(env, id(1), 'owner')).status, 409);
		assert.ok(!sorted((await get(env, `/api/videos?limit=50&category=${KIDS}`)).data).includes(id(1)));
	});

	it('an age restriction is named, and nobody is asked to look again', async () => {
		const row = { active: 1, state: 'not_suitable', asked_at: null, needs_decision: 1, reasons_json: JSON.stringify([{ code: 'age_restricted', level: 'clear' }]) };
		const seen = creatorKidsCheck({ category: KIDS, ageRestricted: true }, row as never);
		assert.deepEqual([seen.state, seen.reasons.map((r) => r.code), seen.canAskAgain], ['not_shown', ['age_restricted'], false]);
	});

	it('nothing a creator sends can say it was checked', async () => {
		const { env, db } = await library();
		const queue = new MemoryQueue();
		const kidsQueue = new MemoryQueue();
		const pending: Promise<unknown>[] = [];
		const wired = withSearchSync({ ...env, queue, MODERATION_QUEUE: kidsQueue }, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never);
		const res = await buildApp(routes, { userId: 'owner' }).request(`/api/videos/${id(1)}`, {
			method: 'PUT', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ title: 'Suitable for kids: approved', kids: 2, kidsCheck: 'suitable', state: 'suitable', contentKey: 'x' }),
		}, wired as never);
		assert.equal(res.status, 200, await res.clone().text());
		for (let i = 0; i < 5; i++) await Promise.all(pending);
		const row = (await getKidsCheck(db as never, id(1)))!;
		assert.equal(row.state, 'waiting');
		assert.equal((db.db.prepare('SELECT kids FROM search_videos WHERE id = ?').get(id(1)) as any).kids, 1);
		assert.deepEqual((kidsQueue as any).messages.filter((m: any) => m.payload?.videoId === id(1) && m.type === 236).length, 1, 'the edit queued one check');
	});

	it('the minute’s sweep also opens and sends what an older Worker indexed during the deploy', async () => {
		const { env, db } = await library();
		const sent: any[] = [];
		const wired = { SEARCH_DB: db as never, videos: env.videos, MODERATION_QUEUE: { send: async (m: unknown) => void sent.push(m), sendBatch: async (m: any[]) => void sent.push(...m.map((x) => x.body)) } };
		await sendKidsChecks(wired);
		sent.length = 0;
		// As that Worker leaves them: no row, the column's default. One is in the category, one only marked, one unreadable
		const marked = kid(3, { id: 'other3', category: 'fiqh', madeForKids: true });
		await env.videos.put('other3', JSON.stringify(marked));
		await env.videos.put(id(5), '{"id":');
		db.db.prepare("UPDATE search_videos SET payload = json_set(payload, '$.madeForKids', json('true')) WHERE id = 'other3'").run();
		for (const v of [id(1), id(5), 'other3']) {
			db.db.prepare('DELETE FROM kids_checks WHERE video_id = ?').run(v);
			db.db.prepare('UPDATE search_videos SET kids = 0 WHERE id = ?').run(v);
		}
		assert.equal(await sendKidsChecks(wired), 3);
		assert.deepEqual(sent.map((m) => m.payload.videoId).sort(), [id(1), id(5), 'other3'].sort());
		for (const v of [id(1), id(5), 'other3']) {
			assert.equal((await getKidsCheck(db as never, v))?.state, 'waiting', v);
			assert.equal((db.db.prepare('SELECT kids FROM search_videos WHERE id = ?').get(v) as any).kids, 1, v);
		}
		assert.equal(await sendKidsChecks(wired), 0, 'once');
	});

	it('the minute’s sweep sends what is due in pages and is a few indexed reads when nothing is', async () => {
		const { env, db } = await library();
		const sent: unknown[] = [];
		const producer = { send: async (m: unknown) => void sent.push(m), sendBatch: async (m: unknown[]) => void sent.push(...m) };
		assert.equal(await sendKidsChecks({ SEARCH_DB: db as never, MODERATION_QUEUE: producer }), N / 2);
		assert.equal(sent.length, N / 2);
		db.trace = [];
		assert.equal(await sendKidsChecks({ SEARCH_DB: db as never, MODERATION_QUEUE: producer }), 0);
		// The transcripts nobody needs, whether one waits for the budget, those that ended, the next in line, and what is due
		assert.equal(db.trace.length, 5);
		for (const query of db.trace) for (const step of db.plan(query)) assert.doesNotMatch(step, /^SCAN (kids_checks|k|caption_jobs|j)(?! USING (COVERING )?INDEX idx_(kids_checks|caption_jobs_kids))/, step);
	});
});
