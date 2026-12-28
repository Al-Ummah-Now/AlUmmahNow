/**
 * New and live in a member's subscriptions (Story 29.15): paging over every subscription, sort, filter,
 * search, the side menu and the visits. Real endpoints and SQL against node:sqlite.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionsList } from '../src/endpoints/channel/SubscriptionsList';
import { SubscriptionFeed } from '../src/endpoints/channel/SubscriptionFeed';
import { SubscriptionMenu, SubscriptionVisit } from '../src/endpoints/channel/SubscriptionMenu';
import { eraseUserSubscriptions, exportUserSubscriptions, subscribe } from '../src/lib/subscription-store';
import { isNewSince, NEW_VIDEO_WINDOW_MS } from '../src/lib/subscription-activity';
import { addViewerBlock } from '../src/lib/viewerBlocks';
import { MemoryBucket, buildApp } from './helpers';
import { createSqliteD1 } from './sqlite-d1';
import { SqliteD1 } from './search-sqlite-d1';

import { syncLiveMetadata } from '@al-ummah/shared-types';

const DAY = 86_400_000;
const now = Date.now();

interface Seed { id: string; name: string; ar?: string; latest?: number; live?: boolean; hidden?: boolean }

async function world(channels: Seed[], subscribedAt = now - 30 * DAY) {
	const search = new SqliteD1();
	const notifications = createSqliteD1();
	const bucket: Record<string, unknown> = {};
	let at = subscribedAt;
	for (const c of channels) {
		const nameLocalized = c.ar ? { ar: c.ar } : undefined;
		bucket[c.id] = { id: c.id, userId: `owner-${c.id}`, name: c.name, nameLocalized, subscriptions: [], videos: [], playlists: [], dateCreated: new Date(at).toISOString() };
		await search.prepare('INSERT INTO search_channels (id, visible, payload) VALUES (?, ?, ?)').bind(c.id, c.hidden ? 0 : 1, JSON.stringify({ id: c.id, name: c.name, nameLocalized, handle: `h-${c.id}` })).run();
		if (c.latest) {
			// An older video and a hidden newer one change nothing
			for (const [suffix, created, visible] of [['a', c.latest - DAY, 1], ['b', c.latest, 1], ['c', c.latest + 1000, 0]] as const) {
				await search.prepare('INSERT INTO search_videos (id, channel_id, visible, created_at, payload) VALUES (?, ?, ?, ?, ?)')
					.bind(`${c.id}-${suffix}`, c.id, visible, created, '{}').run();
			}
		}
		// The streams as their records are indexed: only one on air that everyone may see makes a channel live
		const stream = (id: string, over: object) => syncLiveMetadata(search as never, `${c.id}-${id}`, { id: `${c.id}-${id}`, channelId: c.id, userId: `owner-${c.id}`, title: id, status: 'live', dateCreated: new Date(now).toISOString(), ...over }, 1);
		if (c.live) await stream('on-air', {});
		else {
			await stream('private', { isPrivate: true });
			await stream('hidden', { isHidden: true });
			await stream('over', { status: 'ended', vodUrl: 'https://live.example.test/vod.m3u8' });
			await stream('soon', { status: 'scheduled', scheduledStartTime: new Date(now + DAY).toISOString() });
		}
		await subscribe(notifications as unknown as D1Database, { id: c.id, subscriptions: [] }, { userId: 'me' }, at++);
	}
	return { channels: new MemoryBucket(bucket), profiles: new MemoryBucket({ me: { id: 'me' }, other: { id: 'other' } }), videos: new MemoryBucket({}), NOTIFICATIONS_DB: notifications, SEARCH_DB: search } as any;
}

const app = (userId = 'me') => buildApp((r: any) => {
	r.get('/api/profile/subscriptions', SubscriptionsList);
	r.get('/api/profile/subscriptions/feed', SubscriptionFeed);
	r.get('/api/profile/subscriptions/menu', SubscriptionMenu);
	r.post('/api/profile/subscriptions/visits', SubscriptionVisit);
}, { userId });
const get = async (e: any, path = '', userId?: string) => {
	const res = await app(userId).request(`/api/profile/subscriptions${path}`, {}, e);
	return { status: res.status, body: (await res.json()) as any };
};
const visit = async (e: any, body: unknown, userId?: string) =>
	(await app(userId).request('/api/profile/subscriptions/visits', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, e)).status;
const ids = (r: { body: any }) => r.body.data.map((c: any) => c.id);

const FOUR: Seed[] = [
	{ id: 'quiet', name: 'Zad' },
	{ id: 'old', name: 'Fiqh', ar: 'فقه', latest: now - 20 * DAY },
	{ id: 'fresh', name: 'adab', ar: 'أدب', latest: now - 2 * DAY },
	{ id: 'live', name: 'Quran', ar: 'قرآن', latest: now - 25 * DAY, live: true },
];

describe('GET /api/profile/subscriptions', () => {
	it('pages over every subscription, past the first hundred', async () => {
		const e = await world(Array.from({ length: 130 }, (_, i) => ({ id: `c${String(i).padStart(3, '0')}`, name: `Channel ${i}` })));
		const seen = new Set<string>();
		for (let page = 1; page <= 3; page++) {
			const r = await get(e, `?page=${page}&pageSize=50&sort=name`);
			assert.equal(r.body.total, 130);
			for (const id of ids(r)) seen.add(id);
		}
		assert.equal(seen.size, 130);
		assert.equal((await get(e, '?pageSize=5000')).body.data.length, 100, 'a page has at most 100');
	});

	it('the plain list is as before: by subscription, without the activity fields', async () => {
		const r = await get(await world(FOUR));
		assert.deepEqual(ids(r), ['quiet', 'old', 'fresh', 'live']);
		assert.equal('hasNew' in r.body.data[0], false);
		assert.equal('counts' in r.body, false);
	});

	it('sorts by activity, name in the page language, and subscription', async () => {
		const e = await world(FOUR);
		assert.deepEqual(ids(await get(e, '?sort=activity')), ['live', 'fresh', 'old', 'quiet']);
		assert.deepEqual(ids(await get(e, '?sort=name&lang=en')), ['fresh', 'old', 'live', 'quiet']);
		assert.deepEqual(ids(await get(e, '?sort=name&lang=ar')), ['fresh', 'old', 'live', 'quiet']);
		assert.deepEqual(ids(await get(e, '?sort=recent')), ['live', 'fresh', 'old', 'quiet']);
	});

	it('filters new and live, and counts each over the whole list', async () => {
		const e = await world(FOUR);
		const fresh = await get(e, '?filter=new');
		assert.deepEqual(ids(fresh), ['fresh']);
		assert.equal(fresh.body.total, 1);
		assert.deepEqual(fresh.body.counts, { all: 4, new: 1, live: 1 });
		assert.equal(fresh.body.data[0].latestVideoAt, new Date(now - 2 * DAY).toISOString());
		assert.deepEqual(ids(await get(e, '?filter=live')), ['live']);
	});

	it('searches names in both languages and handles, ignoring marks and case', async () => {
		const e = await world(FOUR);
		assert.deepEqual(ids(await get(e, `?q=${encodeURIComponent('أَدَب')}`)), ['fresh']);
		assert.deepEqual(ids(await get(e, '?q=QUR')), ['live']);
		assert.deepEqual(ids(await get(e, '?q=h-old')), ['old']);
		assert.deepEqual(ids(await get(e, '?q=nothing')), []);
	});

	it('a channel the public cannot find stays listed, so it can be unsubscribed from', async () => {
		const e = await world([{ id: 'gone', name: 'Gone', hidden: true }, FOUR[2]]);
		assert.deepEqual(ids(await get(e, '?sort=name')), ['fresh', 'gone']);
	});

	it('without the search index the plain list works and sorting says it is unavailable', async () => {
		const e = await world(FOUR);
		delete e.SEARCH_DB;
		assert.equal((await get(e)).status, 200);
		assert.equal((await get(e, '?sort=activity')).status, 503);
		assert.equal((await get(e, '/menu')).status, 503);
	});
});

describe('visits', () => {
	it('opening a channel clears its dot, for that member only', async () => {
		const e = await world(FOUR);
		await subscribe(e.NOTIFICATIONS_DB, { id: 'fresh', subscriptions: [] }, { userId: 'other' }, now - 30 * DAY);
		assert.equal(await visit(e, { target: 'channel', channelId: 'fresh' }), 200);
		assert.deepEqual(ids(await get(e, '?filter=new')), []);
		assert.deepEqual(ids(await get(e, '?filter=new', 'other')), ['fresh']);
	});

	it('mark all as seen clears every dot; a channel without a subscription is left alone', async () => {
		const e = await world([...FOUR, { id: 'fresh2', name: 'Two', latest: now - DAY }]);
		assert.equal((await get(e, '?filter=new')).body.total, 2);
		assert.equal(await visit(e, { target: 'channel', channelId: 'not-mine' }), 200);
		assert.equal((await get(e, '?filter=new')).body.total, 2);
		await visit(e, { target: 'all' });
		assert.equal((await get(e, '?filter=new')).body.total, 0);
		assert.equal(await visit(e, { target: 'channel' }), 400);
	});

	it('the feed has its own last visit, which leaves the dots', async () => {
		const e = await world(FOUR);
		assert.equal((await get(e, '/feed')).body.lastVisitAt, null);
		await visit(e, { target: 'feed' });
		const at = Date.parse((await get(e, '/feed')).body.lastVisitAt);
		assert.ok(at >= now);
		assert.equal('lastVisitAt' in (await get(e, '/feed?cursor=5')).body, false);
		assert.equal((await get(e, '?filter=new')).body.total, 1);
	});

	it('is exported and erased with the account', async () => {
		const e = await world(FOUR);
		await visit(e, { target: 'channel', channelId: 'fresh' });
		await visit(e, { target: 'feed' });
		const rows = await exportUserSubscriptions(e.NOTIFICATIONS_DB, 'me');
		assert.equal(rows.filter((r) => r.channelLastVisitedAt !== null).length, 1);
		assert.equal(await eraseUserSubscriptions(e.NOTIFICATIONS_DB, 'me'), 4);
		assert.equal(e.NOTIFICATIONS_DB.rows('SELECT * FROM subscription_feed_visits').length, 0);
	});

	it('new: after the last visit, within the window, never in the future', () => {
		assert.equal(isNewSince(now - DAY, now - 2 * DAY, now), true);
		assert.equal(isNewSince(now - DAY, now, now), false);
		assert.equal(isNewSince(now - NEW_VIDEO_WINDOW_MS - 1, null, now), false);
		assert.equal(isNewSince(now + DAY, null, now), false);
		assert.equal(isNewSince(null, null, now), false);
	});
});

describe('GET /api/profile/subscriptions/menu', () => {
	it('live, then new, then by the newest video; at most eight, with the full count', async () => {
		const e = await world([...FOUR, ...Array.from({ length: 10 }, (_, i) => ({ id: `x${i}`, name: `X${i}` })), { id: 'gone', name: 'Gone', hidden: true }]);
		const r = await get(e, '/menu');
		assert.deepEqual(ids(r).slice(0, 3), ['live', 'fresh', 'old']);
		assert.equal(r.body.data.length, 8);
		assert.equal(r.body.total, 15);
		assert.deepEqual(r.body.data[1], { id: 'fresh', name: 'adab', nameLocalized: { ar: 'أدب' }, handle: 'h-fresh', isLive: false, hasNew: true });
	});

	it('costs one query on the search index, however many channels', async () => {
		const e = await world(FOUR);
		e.SEARCH_DB.trace = [];
		await get(e, '/menu');
		// The feature switches are kept for 30 seconds, whoever asks
		assert.equal(e.SEARCH_DB.trace.filter((q: { sql: string }) => !q.sql.includes('feature_switches')).length, 1);
	});

	it('nothing subscribed: an empty list', async () => {
		assert.deepEqual((await get(await world([]), '/menu')).body, { success: true, data: [], total: 0 });
	});

	it('page by page: every channel once, in one order (the Subscriptions page row)', async () => {
		const many = Array.from({ length: 65 }, (_, i) => ({ id: `n${String(i).padStart(2, '0')}`, name: `N${i}`, latest: now - (20 + i) * DAY }));
		const e = await world([...FOUR, ...many]);
		const pages = [];
		for (let page = 1; page <= 3; page++) pages.push(await get(e, `/menu?page=${page}&pageSize=30`));
		assert.deepEqual(pages.map((p) => [p.body.data.length, p.body.hasMore, p.body.total, p.body.page, p.body.pageSize]), [[30, true, 69, 1, 30], [30, true, 69, 2, 30], [9, false, 69, 3, 30]]);
		const all = pages.flatMap(ids);
		assert.equal(new Set(all).size, 69);
		// Live, new, then the newest video; without a video last
		assert.deepEqual(all.slice(0, 2), ['live', 'fresh']);
		assert.equal(all.at(-1), 'quiet');
		assert.deepEqual(ids(await get(e, '/menu')), all.slice(0, 8), 'the side menu has the same order');
	});

	it('asked for with either parameter, within bounds', async () => {
		const e = await world(FOUR);
		assert.deepEqual([(await get(e, '/menu?page=1')).body.pageSize, (await get(e, '/menu?pageSize=2')).body.page], [30, 1]);
		assert.deepEqual((await get(e, '/menu?page=9')).body.data, []);
		assert.equal((await get(e, '/menu?page=9')).body.hasMore, false);
		assert.equal((await get(e, '/menu?pageSize=5000')).body.pageSize, 100);
		assert.equal((await get(e, '/menu?page=0&pageSize=0')).body.pageSize, 1);
	});

	it('a page is full although channels that are not public are left out; they stay in the count', async () => {
		const e = await world([{ id: 'gone', name: 'Gone', hidden: true, latest: now }, ...FOUR]);
		const r = await get(e, '/menu?page=1&pageSize=4');
		assert.deepEqual(ids(r), ['live', 'fresh', 'old', 'quiet']);
		assert.equal(r.body.hasMore, false);
		assert.equal(r.body.total, 5);
	});

	it('never a channel the member blocked, in the menu or the row; others still see it', async () => {
		const e = await world(FOUR);
		await subscribe(e.NOTIFICATIONS_DB, { id: 'live', subscriptions: [] }, { userId: 'other' }, now - 30 * DAY);
		await addViewerBlock(e.SEARCH_DB, 'me', 'channel', 'live');
		// A person with the same id as a channel is another kind of block
		await addViewerBlock(e.SEARCH_DB, 'me', 'user', 'fresh');
		assert.deepEqual(ids(await get(e, '/menu')), ['fresh', 'old', 'quiet']);
		const row = await get(e, '/menu?pageSize=2');
		assert.deepEqual([ids(row), row.body.total, row.body.hasMore], [['fresh', 'old'], 4, true]);
		assert.deepEqual(ids(await get(e, '/menu', 'other')), ['live']);
		// All subscriptions keeps it, to unsubscribe from
		assert.equal((await get(e, '?sort=activity')).body.total, 4);
	});
});
