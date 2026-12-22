/**
 * "Not interested" videos (Epic 29.11, #372): a viewer's suggestions leave out what they marked, from the next
 * page load, on every device signed in and on this device signed out; search and channels still show it; Undo;
 * the featured video picks another one; GDPR export and erasure.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { MAX_GUEST_NOT_INTERESTED, NOT_INTERESTED_HEADER, decodeNotInterested, encodeNotInterested } from '@al-ummah/shared-types';
import { NotInterestedAdd, NotInterestedDetails, NotInterestedList, NotInterestedMerge, NotInterestedRemove } from '../src/endpoints/not-interested/notInterested';
import { MAX_NOT_INTERESTED, addNotInterested, listNotInterested, mergeNotInterested } from '../src/lib/notInterested';
import { isFilteredRoute, isSuggestionList, viewerBlockFilter } from '../src/lib/viewer-block-filter';
import { resetFeaturedCacheForTests, resolveFeatured } from '../src/lib/ranking/featured';
import { collectUserData, eraseUserData } from '../src/lib/privacy/user-data';
import { OperationBudget } from '../src/lib/privacy/scan';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, buildApp } from './helpers';

const ROUTES = (router: any) => {
	router.get('/api/not-interested', NotInterestedList);
	router.post('/api/not-interested', NotInterestedAdd);
	router.post('/api/not-interested/merge', NotInterestedMerge);
	router.post('/api/not-interested/details', NotInterestedDetails);
	router.delete('/api/not-interested/:id', NotInterestedRemove);
};
const video = (id: string, extra: object = {}) => ({ id, title: `Video ${id}`, channelId: 'ch', userId: 'owner', isPublic: true, uploadStatus: 'ready', width: 1920, height: 1080, duration: 600, dateCreated: '2026-12-01T00:00:00.000Z', ...extra });

function env() {
	return {
		SEARCH_DB: new SqliteD1() as unknown as D1Database,
		videos: new MemoryBucket({ v1: video('v1', { titleLocalized: { ar: 'مرئي ١' } }), v2: video('v2'), secret: video('secret', { isPublic: false }) }),
		channels: new MemoryBucket({ ch: { id: 'ch', name: 'Channel', nameLocalized: { ar: 'قناة' }, userId: 'owner' } }),
	};
}

async function call(e: unknown, userId: string | null, method: string, path: string, body?: unknown) {
	const res = await buildApp(ROUTES, userId ? { userId } : null).request(path, {
		method,
		headers: { 'content-type': 'application/json' },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	}, e as never);
	return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

describe('not interested: the routes', () => {
	it('marks a video for one viewer only, lists it with its card fields, and takes it off again', async () => {
		const e = env();
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested', { id: 'v1' })).body.added, true);
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested', { id: 'v1' })).body.added, false);
		const list = await call(e, 'u1', 'GET', '/api/not-interested?details=true');
		assert.equal(list.headers.get('cache-control'), 'private, no-store');
		assert.equal(list.body.items.length, 1);
		assert.equal(list.body.items[0].video.titleLocalized.ar, 'مرئي ١');
		assert.equal(list.body.items[0].video.channelNameLocalized.ar, 'قناة');
		assert.deepEqual((await call(e, 'u2', 'GET', '/api/not-interested')).body.items, []);
		assert.equal((await call(e, 'u1', 'DELETE', '/api/not-interested/v1')).body.removed, true);
		assert.equal((await call(e, 'u1', 'DELETE', '/api/not-interested/v1')).body.removed, false);
		assert.deepEqual((await call(e, 'u1', 'GET', '/api/not-interested')).body.items, []);
	});

	it('needs a signed-in viewer, a well-formed id and a public video', async () => {
		const e = env();
		assert.equal((await call(e, null, 'GET', '/api/not-interested')).status, 401);
		assert.equal((await call(e, null, 'POST', '/api/not-interested', { id: 'v1' })).status, 401);
		assert.equal((await call(e, null, 'DELETE', '/api/not-interested/v1')).status, 401);
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested', { id: '../v1' })).status, 400);
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested', { id: 'secret' })).status, 404);
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested', { id: 'nope' })).status, 404);
	});

	it("merges a signed-out device's list in its order, and tells a signed-out device its titles", async () => {
		const e = env();
		assert.equal((await call(e, 'u1', 'POST', '/api/not-interested/merge', { ids: ['v2', 'v1', 'v2'] })).body.added, 2);
		assert.deepEqual((await call(e, 'u1', 'GET', '/api/not-interested')).body.items.map((i: any) => i.id), ['v2', 'v1']);
		const details = await call(e, null, 'POST', '/api/not-interested/details', { ids: ['v1', 'secret'] });
		assert.equal(details.body.items[0].video.title, 'Video v1');
		assert.equal(details.body.items[1].video, null, 'a private video says nothing about itself');
		const tooMany = Array.from({ length: MAX_GUEST_NOT_INTERESTED + 1 }, (_, i) => `x${i}`);
		assert.equal((await call(e, null, 'POST', '/api/not-interested/details', { ids: tooMany })).status, 400);
	});

	it('keeps the newest MAX_NOT_INTERESTED, dropping the oldest', async () => {
		const db = env().SEARCH_DB as never;
		await mergeNotInterested(db, 'u1', Array.from({ length: MAX_NOT_INTERESTED }, (_, i) => `x${i}`), 1_800_000_000_000);
		assert.equal(await addNotInterested(db, 'u1', 'newest', 1_800_000_001_000), true);
		const ids = (await listNotInterested(db, 'u1')).map((r) => r.id);
		assert.equal(ids.length, MAX_NOT_INTERESTED);
		assert.equal(ids[0], 'newest');
		assert.ok(!ids.includes(`x${MAX_NOT_INTERESTED - 1}`));
	});

	it('reads through its indexes', async () => {
		const db = env().SEARCH_DB as any;
		for (const sql of [
			"SELECT video_id, created_at FROM viewer_not_interested WHERE user_id = 'u' ORDER BY created_at DESC, video_id LIMIT 5",
			"DELETE FROM viewer_not_interested WHERE user_id = 'u'",
		]) {
			const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
			assert.doesNotMatch(results.map((r: any) => r.detail).join(' | '), /SCAN viewer_not_interested/, sql);
		}
	});
});

describe('not interested: the lists', () => {
	const answer = { data: [video('v1'), video('v2')], cursor: 'next' };
	const app = (userId: string | null) => {
		const a = new Hono();
		a.use('/api/*', async (c, next) => {
			if (userId) c.set('userId' as never, userId as never);
			await next();
		});
		a.use('/api/*', viewerBlockFilter);
		a.get('/api/*', (c) => {
			c.header('Cache-Control', 'public, max-age=60');
			return c.json(answer);
		});
		return a;
	};
	const ids = async (res: Response) => ((await res.json()) as any).data.map((v: any) => v.id);

	it('covers what the site suggests, and not what the viewer looks up', () => {
		for (const path of ['/api/discovery/home', '/api/discovery/featured', '/api/v1/recommendations', '/api/shorts', '/api/trending', '/api/explore', '/api/videos', '/api/videos/sections/by-category/fiqh', '/api/videos/sections/recommended']) {
			assert.equal(isSuggestionList(path), true, path);
			assert.equal(isFilteredRoute(path), true, path);
		}
		for (const path of ['/api/search', '/api/search/suggestions', '/api/channels/ch/videos', '/api/profile/subscriptions/feed', '/api/videos/v1/comments', '/api/live-streams']) assert.equal(isSuggestionList(path), false, path);
		assert.equal(isSuggestionList('/api/videos', { channelId: 'ch' }), false);
		assert.equal(isSuggestionList('/api/videos', { q: 'tafsir' }), false);
	});

	it('leaves a marked video out of the very next suggestion list, and Undo brings it back', async () => {
		const e = env();
		await call(e, 'u1', 'POST', '/api/not-interested', { id: 'v1' });
		const next = await app('u1').request('/api/videos', {}, e as never);
		assert.equal(next.headers.get('cache-control'), 'private, no-store');
		assert.match(next.headers.get('vary') ?? '', /X-Not-Interested/);
		assert.deepEqual(await ids(next), ['v2']);
		assert.deepEqual(await ids(await app('u1').request('/api/videos?channelId=ch', {}, e as never)), ['v1', 'v2']);
		assert.deepEqual(await ids(await app('u1').request('/api/search?q=video', {}, e as never)), ['v1', 'v2']);
		assert.deepEqual(await ids(await app('u2').request('/api/videos', {}, e as never)), ['v1', 'v2']);
		await call(e, 'u1', 'DELETE', '/api/not-interested/v1');
		assert.deepEqual(await ids(await app('u1').request('/api/videos', {}, e as never)), ['v1', 'v2']);
	});

	it("does the same for a signed-out device's list; other guests stay cacheable", async () => {
		const res = await app(null).request('/api/videos', { headers: { [NOT_INTERESTED_HEADER]: encodeNotInterested(['v2']) } }, {} as never);
		assert.equal(res.headers.get('cache-control'), 'private, no-store');
		assert.deepEqual(await ids(res), ['v1']);
		const plain = await app(null).request('/api/videos', {}, {} as never);
		assert.equal(plain.headers.get('cache-control'), 'public, max-age=60');
	});

	it('serves the list unfiltered when the index cannot be read', async () => {
		const broken = { prepare() { throw new Error('D1 down'); } };
		const res = await app('u1').request('/api/videos', {}, { SEARCH_DB: broken } as never);
		assert.equal(res.status, 200);
		assert.deepEqual(await ids(res), ['v1', 'v2']);
	});

	it('packs ids for the cookie: UUIDs short, order and duplicates kept right, nonsense ignored', () => {
		const uuid = '0b9f3c1a-7c1e-4d3a-9b52-6f1d2e3a4b5c';
		const packed = encodeNotInterested([uuid, 'v1', uuid]);
		assert.equal(packed.length, 23 + 1 + 3);
		assert.deepEqual(decodeNotInterested(packed), [uuid, 'v1']);
		assert.deepEqual(decodeNotInterested('nonsense!.v../x.V123'), []);
	});
});

describe('not interested: the featured video', () => {
	it('is another video, even when the marked one is pinned', async () => {
		resetFeaturedCacheForTests();
		const e = env();
		const db = e.SEARCH_DB as any;
		const now = Date.now();
		await db.prepare("INSERT INTO featured_pins (id, surface, video_id, audience, language, priority, starts_at, ends_at, created_by, created_at, updated_at) VALUES ('p1', 'home', 'v1', 'everyone', 'any', 1, ?, NULL, 'admin', ?, ?)").bind(now - 1000, now - 1000, now - 1000).run();
		await db.prepare("INSERT INTO discovery_rails (rail, scope, mode, label, items, signal_items, hash, computed_at) VALUES ('new', '', 'new', 'latest', 2, 0, 'h', ?)").bind(now).run();
		for (const [i, id] of ['v1', 'v2'].entries()) await db.prepare("INSERT INTO discovery_rail_items (rail, scope, position, video_id, reason, score) VALUES ('new', '', ?, ?, 'new', 1)").bind(i + 1, id).run();
		const viewer = { userId: null, language: 'en' as const };
		assert.equal((await resolveFeatured(e as never, 'home', viewer)).video?.id, 'v1');
		const other = await resolveFeatured(e as never, 'home', { ...viewer, hidden: new Set(['v1']) });
		assert.equal(other.video?.id, 'v2');
		assert.equal(other.pinId, null);
		assert.equal((await resolveFeatured(e as never, 'home', viewer)).video?.id, 'v1', 'nobody else is affected');
	});
});

describe('not interested: data export and erasure', () => {
	it("is in the account's export and goes with the account", async () => {
		const e = env();
		await call(e, 'u1', 'POST', '/api/not-interested', { id: 'v1' });
		await call(e, 'u2', 'POST', '/api/not-interested', { id: 'v2' });
		const stores = Object.fromEntries(['channel_sections', 'channel_tabs', 'watch_history', 'community_posts', 'playlists', 'upload-defaults', 'reports', 'subtitles', 'profiles', 'channels', 'videos'].map((k) => [k, new MemoryBucket()]));
		const full = { ...e, ...stores };
		const exported = await collectUserData(full as never, 'u1', new OperationBudget(1000));
		assert.deepEqual(exported.notInterested.map((i: any) => i.videoId), ['v1']);
		await eraseUserData(full as never, 'u1', new OperationBudget(10_000));
		assert.deepEqual(await listNotInterested(e.SEARCH_DB as never, 'u1'), []);
		assert.equal((await listNotInterested(e.SEARCH_DB as never, 'u2')).length, 1);
	});
});
