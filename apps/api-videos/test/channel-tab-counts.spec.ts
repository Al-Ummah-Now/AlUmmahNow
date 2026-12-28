import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { channelTabCounts } from '../src/lib/channelTabCounts';
import { ChannelTabsFetch } from '../src/endpoints/channel/channelTabsFetch';
import { attachLiveChannelVideoCounts } from '../src/lib/search/channelCounts';
import { populateSectionContent } from '../src/lib/channelSectionPopulator';
import { MemoryBucket, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const VISITOR = Promise.resolve({ manages: false, premieresOn: false });

/**
 * Channel tab counts (#1669): what each tab holds for a visitor, so the page hides empty
 * Shorts, Live, Playlists, Community and Channels tabs. Indexed reads only.
 */
function env() {
	const db = new SqliteD1();
	const channel = { id: 'c1', name: 'Community Corner', userId: 'owner', dateCreated: '2026-01-01T00:00:00.000Z', subscribers: [] };
	const videos: Record<string, unknown> = {
		long1: videoFixture({ id: 'long1', channelId: 'c1', duration: 900 }),
		long2: videoFixture({ id: 'long2', channelId: 'c1', duration: 900 }),
		priv: videoFixture({ id: 'priv', channelId: 'c1', duration: 900, isPublic: false }),
		hidden: videoFixture({ id: 'hidden', channelId: 'c1', duration: 900, isHidden: true }),
		processing: videoFixture({ id: 'processing', channelId: 'c1', duration: 900, uploadStatus: 'processing' }),
		short1: videoFixture({ id: 'short1', channelId: 'c1', duration: 30, width: 1080, height: 1920 }),
		'livestream:st1': { id: 'st1', title: 'On air', channelId: 'c1', userId: 'owner', status: 'live', dateCreated: '2026-01-01T00:00:00.000Z' },
		'livestream:st2': { id: 'st2', title: 'Not public', channelId: 'c1', userId: 'owner', status: 'live', isPrivate: true, dateCreated: '2026-01-01T00:00:00.000Z' },
		other: videoFixture({ id: 'other', channelId: 'c2', duration: 900 }),
	};
	const sections = new MemoryBucket({
		'c1/s1': { id: 's1', channelId: 'c1', type: 'featured_channels', channelIds: ['c2', 'c3', 'c1', 'c2'] },
		'c1/s2': { id: 's2', channelId: 'c1', type: 'recent_uploads' },
		'c1/s3': { id: 's3', channelId: 'c1', type: 'subscribed_channels' },
	});
	const raw = {
		SEARCH_DB: db,
		videos: new MemoryBucket(videos),
		channels: new MemoryBucket({ c1: channel, c2: { ...channel, id: 'c2' } }),
		channel_tabs: new MemoryBucket(),
		channel_sections: sections,
	};
	const row = (table: string, id: string, channelId: string, visible: number) =>
		db.db.prepare(`INSERT INTO ${table} (id, channel_id, visible, payload) VALUES (?, ?, ?, '{}')`).run(id, channelId, visible);
	row('search_playlists', 'p1', 'c1', 1);
	row('search_playlists', 'p2', 'c1', 0);
	row('search_posts', 'post1', 'c1', 1);
	row('search_posts', 'post2', 'c1', 1);
	row('search_posts', 'post3', 'c2', 1);
	return { raw, db };
}

describe('channel tab counts', () => {
	it('counts what a visitor sees on each tab', async () => {
		const { raw } = env();
		await runOwnershipPass(raw as never, 'channel');
		await runOwnershipPass(raw as never, 'video');
		await runOwnershipPass(raw as never, 'stream');
		raw.SEARCH_DB.trace = [];
		const counts = await channelTabCounts(raw as never, 'c1', VISITOR);
		for (const table of ['search_playlists', 'search_posts', 'live_stream_metadata']) {
			const query = raw.SEARCH_DB.trace.find((q) => q.sql.includes('FROM ' + table));
			assert.ok(query);
			assert.match(raw.SEARCH_DB.plan(query).join(' '), /channel_id=\?/);
		}
		// Private, hidden and processing videos never count; featured ids are unique and not the channel itself;
		// a subscriptions section without the owner's consent shows nothing
		assert.deepEqual(counts, { counts: { videos: 2, shorts: 1, live: 1, playlists: 1, community: 2, channels: 2 } });
	});

	it('is null (every tab shown) while the ownership index is incomplete', async () => {
		const { raw } = env();
		assert.equal(await channelTabCounts(raw as never, 'c1', VISITOR), null);
	});

	it('GET /api/channels/:id/tabs returns the counts with the config', async () => {
		const { raw } = env();
		await runOwnershipPass(raw as never, 'channel');
		await runOwnershipPass(raw as never, 'video');
		const app = buildApp(r => r.get('/api/channels/:id/tabs', ChannelTabsFetch), null);
		const res = await app.request('/api/channels/c1/tabs', {}, raw);
		assert.equal(res.status, 200);
		const body = (await res.json()) as { tabs: unknown[]; counts?: Record<string, number> };
		assert.ok(body.tabs.length >= 7);
		assert.equal(body.counts?.shorts, 1);
		assert.equal(body.counts?.channels, 2);
	});

	it('reuses the section count only while every listed key and etag matches', async (t) => {
		const { raw } = env();
		await runOwnershipPass(raw as never, 'video');
		const bucket = raw.channel_sections;
		for (let n = 0; n < 9; n++) await bucket.put('c1/extra' + n, JSON.stringify({ type: 'recent_uploads' }));
		const get = bucket.get.bind(bucket);
		let reads = 0;
		bucket.get = async (key) => {
			reads++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			return get(key);
		};
		const cache = new Map<string, Response>();
		const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
		Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
			match: async (url: string) => cache.get(url)?.clone(),
			put: async (url: string, response: Response) => { cache.set(url, response); },
		} } });
		t.after(() => { if (previous) Object.defineProperty(globalThis, 'caches', previous); else Reflect.deleteProperty(globalThis, 'caches'); });
		const app = buildApp(r => r.get('/api/channels/:id/tabs', ChannelTabsFetch), null);
		const read = async () => {
			const res = await app.request('/api/channels/c1/tabs', {}, raw);
			return ((await res.json()) as { counts: { channels: number } }).counts.channels;
		};
		for (const phase of ['cold', 'repeat']) {
			const start = performance.now();
			assert.equal(await read(), 2);
			t.diagnostic(phase + ' GET ' + Math.round(performance.now() - start) + ' ms, section body reads ' + reads);
		}
		assert.equal(reads, 12);
		await bucket.put('c1/s1', JSON.stringify({ type: 'featured_channels', channelIds: ['c4'] }));
		assert.equal(await read(), 1);
		await bucket.delete('c1/s1');
		assert.equal(await read(), 0);
	});

	it('checks current channel visibility before serving the tab configuration and counts', async () => {
		const { raw } = env();
		const visitor = buildApp(r => r.get('/api/channels/:id/tabs', ChannelTabsFetch), null);
		for (const flag of ['isPrivate', 'isDeleted', 'isHidden', 'isSuspended']) {
			await raw.channels.put('c1', JSON.stringify({ id: 'c1', userId: 'owner', [flag]: true }));
			const res = await visitor.request('/api/channels/c1/tabs', {}, raw);
			assert.equal(res.status, 404, flag);
		}
	});

	it('channel cards (search, Explore) take the video count from the index, not the stale indexed payload', async () => {
		const { raw } = env();
		await runOwnershipPass(raw as never, 'channel');
		await runOwnershipPass(raw as never, 'video');
		const cards = [{ id: 'c1', videosCount: 0 }, { id: 'c2', videosCount: 0 }];
		await attachLiveChannelVideoCounts(raw as never, cards);
		// c1: the two long videos and the Short; c2: one video
		assert.deepEqual(cards.map((c) => c.videosCount), [3, 1]);
	});

	it('channel cards keep the indexed count while the ownership index is incomplete', async () => {
		const { raw } = env();
		const cards = [{ id: 'c1', videosCount: 7 }];
		await attachLiveChannelVideoCounts(raw as never, cards);
		assert.equal(cards[0].videosCount, 7);
	});

	it('a featured channels section shows each channel with its indexed video count (the stored channel says 0)', async () => {
		const { raw } = env();
		await runOwnershipPass(raw as never, 'channel');
		await runOwnershipPass(raw as never, 'video');
		const content = await populateSectionContent({ id: 's1', channelId: 'c1', type: 'featured_channels', channelIds: ['c2'] } as never, raw as never);
		const channels = (content as { channels?: Array<{ id: string; videosCount: number }> }).channels ?? [];
		assert.deepEqual(channels.map((c) => [c.id, c.videosCount]), [['c2', 1]]);
	});
});
