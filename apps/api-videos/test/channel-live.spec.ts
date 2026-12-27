/**
 * A channel's Live tab: its real streams (`livestream:<id>` records), counted by the rule they are listed by.
 * Records are written the way the create, start and end paths store them, through the index sync of every write.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, writeFeatureSwitch } from '@al-ummah/shared-types';
import { ChannelLiveList } from '../src/endpoints/channel/channelLiveList';
import { ChannelShortsList } from '../src/endpoints/channel/channelShortsList';
import { ChannelTabsFetch } from '../src/endpoints/channel/channelTabsFetch';
import { ChannelVideosList } from '../src/endpoints/channel/channelVideosList';
import { LiveStreamsList } from '../src/endpoints/live/liveStreamsList';
import { markStreamEnded, markStreamLive } from '../src/lib/live/streams';
import { populateSectionContent } from '../src/lib/channelSectionPopulator';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { withSearchSync } from '../src/lib/search/sync';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Json = Record<string, any>;
const HOUR = 3_600_000;
const VOD = 'https://live.example.test/hls/session/vod.m3u8';

beforeEach(() => forgetFeatureSwitches());

async function setup() {
	const db = new SqliteD1();
	const raw: Json = { SEARCH_DB: db, NOTIFICATIONS_DB: createSqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue(), queue: new MemoryQueue() };
	for (const b of ['videos', 'channels', 'profiles', 'playlists', 'community_posts', 'channel_tabs', 'channel_sections']) raw[b] = new MemoryBucket();
	const env = withSearchSync(raw, { waitUntil: () => undefined }) as Json;
	await env.channels.put('ch1', JSON.stringify({
		id: 'ch1', userId: 'owner', name: 'Channel', nameLocalized: { en: 'Channel', ar: 'قناة' }, avatarUrl: 'https://img.example.test/a.jpg',
		members: [{ userId: 'admin', role: 'admin' }, { userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' }],
	}));
	await env.channels.put('ch2', JSON.stringify({ id: 'ch2', userId: 'other', name: 'Other' }));
	// The counts of the other tabs wait for the first full pass, as they always did
	await runOwnershipPass(raw as never, 'channel');
	await runOwnershipPass(raw as never, 'video');
	const now = Date.now();
	const at = (ms: number) => new Date(now + ms).toISOString();
	/** A record as LiveStreamCreate stores it */
	const put = (id: string, over: Json = {}) => env.videos.put(`livestream:${id}`, JSON.stringify({
		id, title: `Stream ${id}`, userId: 'owner', channelId: 'ch1', status: 'scheduled', isPrivate: false, allowChat: true, currentViewers: 0, peakViewers: 0,
		tags: [], views: 0, likes: [], dislikes: [], comments: [], dateCreated: at(-48 * HOUR), dateModified: at(-48 * HOUR), scheduledStartTime: at(HOUR),
		streamKey: 'secret-key', rtmpUrl: 'rtmp://ingest.example.test/live', sessionId: 'session', ...over,
	}));
	const flip = async (key: 'livePremieres' | 'liveEvents', enabled: boolean) => {
		const row = db.db.prepare('SELECT version FROM feature_switches WHERE key = ?').get(key) as Json | undefined;
		await writeFeatureSwitch(env as never, { key, enabled, expectedVersion: row?.version ?? 0, actorId: 'usr_a', currentStored: !enabled });
		forgetFeatureSwitches();
	};
	const get = async (userId: string | null, path: string, over: Json = {}) => {
		const app = buildApp((r) => {
			r.get('/api/channels/:id/live', ChannelLiveList);
			r.get('/api/channels/:id/tabs', ChannelTabsFetch);
			r.get('/api/channels/:id/videos', ChannelVideosList);
			r.get('/api/channels/:id/shorts', ChannelShortsList);
			r.get('/api/live-streams', LiveStreamsList);
		}, userId ? { userId } : null);
		const res = await app.request(path, {}, { ...env, ...over });
		return { status: res.status, headers: res.headers, json: (await res.json()) as Json };
	};
	const ids = async (userId: string | null = null, query = '') => ((await get(userId, `/api/channels/ch1/live${query}`)).json.data as Json[]).map((s) => s.id);
	const count = async (userId: string | null = null) => (await get(userId, '/api/channels/ch1/tabs')).json.counts?.live as number;
	/** What the tab lists is what it counts */
	const same = async (userId: string | null, expected: string[], message: string) => {
		assert.deepEqual(await ids(userId, '?limit=50'), expected, `${message}: listed`);
		assert.equal(await count(userId), expected.length, `${message}: counted`);
	};
	return { db, raw, env, now, at, put, flip, get, ids, count, same };
}

const ended = (t: { at: (ms: number) => string }, endedAgo: number, over: Json = {}): Json => ({
	status: 'ended', scheduledStartTime: undefined, actualStartTime: t.at(-endedAgo - HOUR), actualEndTime: t.at(-endedAgo), vodUrl: VOD, ...over,
});

describe('a channel\'s Live tab', () => {
	it('shows a stream from the moment it starts until it ends, then its recording', async () => {
		const t = await setup();
		await t.put('s1', { scheduledStartTime: undefined });
		await t.same(null, [], 'made, not started');
		await markStreamLive(t.env as never, 's1');
		await t.same(null, ['s1'], 'live');
		assert.equal((await t.get(null, '/api/channels/ch1/live')).json.data[0].liveStream.status, 'live');
		await markStreamEnded(t.env as never, 's1', null);
		await t.same(null, [], 'ended without a recording');
		await markStreamLive(t.env as never, 's1');
		await markStreamEnded(t.env as never, 's1', { id: 'session', vod_url: VOD } as never);
		await t.same(null, ['s1'], 'ended with a recording');
		assert.equal((await t.get(null, '/api/channels/ch1/live')).json.data[0].liveStream.status, 'ended');
		await t.env.videos.delete('livestream:s1');
		await t.same(null, [], 'deleted');
	});

	it('lists live now (newest start first), then upcoming (soonest first), then past (latest end first)', async () => {
		const t = await setup();
		await t.put('past-old', ended(t, 72 * HOUR));
		await t.put('up-late', { scheduledStartTime: t.at(48 * HOUR) });
		await t.put('live-old', { status: 'live', actualStartTime: t.at(-3 * HOUR) });
		await t.put('past-new', ended(t, 2 * HOUR));
		await t.put('up-soon', { scheduledStartTime: t.at(HOUR) });
		await t.put('live-new', { status: 'live', actualStartTime: t.at(-HOUR) });
		await t.put('elsewhere', { status: 'live', channelId: 'ch2', userId: 'other' });
		const order = ['live-new', 'live-old', 'up-soon', 'up-late', 'past-new', 'past-old'];
		await t.same(null, order, 'visitor');

		for (const limit of [1, 2, 4]) {
			const seen: string[] = [];
			let cursor = '';
			for (let page = 0; page < 10; page++) {
				const { json } = await t.get(null, `/api/channels/ch1/live?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
				assert.ok(json.data.length <= limit);
				seen.push(...json.data.map((s: Json) => s.id));
				cursor = json.cursor;
				if (!cursor) break;
			}
			assert.deepEqual(seen, order, `pages of ${limit}`);
		}
		assert.deepEqual(await t.ids(null, '?cursor=not-a-cursor'), [], 'a cursor it cannot read ends the list');
		assert.deepEqual(await t.ids(null, '?active=true'), ['live-new', 'live-old'], 'active: live now only');
	});

	it('leaves out what is not there to watch: cancelled, never started, ended off air or without a recording', async () => {
		const t = await setup();
		await t.put('cancelled', { status: 'cancelled' });
		await t.put('stale', { scheduledStartTime: t.at(-7 * HOUR) });
		await t.put('no-time', { scheduledStartTime: undefined });
		await t.put('no-recording', ended(t, HOUR, { vodUrl: undefined }));
		await t.put('never-aired', ended(t, HOUR, { actualStartTime: undefined }));
		await t.same(null, [], 'visitor');
		await t.same('owner', [], 'owner');
		await t.put('late', { scheduledStartTime: t.at(-HOUR) });
		await t.same(null, ['late'], 'an hour late is still upcoming');
	});

	it('private, hidden and held streams are the owner\'s and live.manage members\' only', async () => {
		const t = await setup();
		await t.put('private', { status: 'live', isPrivate: true, actualStartTime: t.at(-HOUR) });
		await t.put('hidden', { isHidden: true });
		await t.put('held', ended(t, HOUR, { review: { status: 'held' } }));
		const visible = (await import('@al-ummah/shared-types')).can;
		for (const userId of [null, 'stranger', 'editor', 'moderator'] as const) {
			const role = userId === 'editor' || userId === 'moderator' ? userId : null;
			if (role && visible(role, 'live.manage')) await t.same(userId, ['private', 'hidden', 'held'], userId!);
			else await t.same(userId, [], String(userId));
		}
		for (const userId of ['owner', 'admin']) await t.same(userId, ['private', 'hidden', 'held'], userId);
		// What the visitor gets says nothing about them
		assert.doesNotMatch(JSON.stringify((await t.get(null, '/api/channels/ch1/live')).json), /private|hidden|held/);
		// An answer made for one person is never shared
		assert.match((await t.get('owner', '/api/channels/ch1/tabs')).headers.get('cache-control') ?? '', /private|no-store/);
	});

	it('scheduled premieres follow their switch; an ended premiere is its video', async () => {
		const t = await setup();
		await t.put('p', { kind: 'premiere', premiereVideoId: 'secret-video' });
		await t.put('p-over', ended(t, HOUR, { kind: 'premiere', premiereVideoId: 'v', vodUrl: undefined }));
		await t.flip('livePremieres', false);
		await t.same(null, [], 'switch off, visitor');
		await t.same('owner', ['p'], 'switch off, owner');
		await t.flip('livePremieres', true);
		await t.same(null, ['p'], 'switch on, visitor');
		assert.doesNotMatch(JSON.stringify((await t.get(null, '/api/channels/ch1/live')).json), /secret-video/);
	});

	it('lists the same streams as the live list and the page\'s own section', async () => {
		const t = await setup();
		await t.put('live', { status: 'live', actualStartTime: t.at(-HOUR) });
		await t.put('up', {});
		await t.put('stale', { scheduledStartTime: t.at(-7 * HOUR) });
		await t.put('past', ended(t, HOUR));
		await t.put('no-recording', ended(t, 2 * HOUR, { vodUrl: undefined }));
		await t.put('private', { status: 'live', isPrivate: true });
		assert.deepEqual((await t.get(null, '/api/live-streams?channelId=ch1&status=live')).json.result.data.map((s: Json) => s.id), ['live']);
		const section = async (filter: string) => ((await populateSectionContent({ id: 'x', channelId: 'ch1', type: 'live_streams', liveFilter: filter, content: { liveFilter: filter } } as never, t.env as never)) as Json).streams.map((s: Json) => s.id);
		assert.deepEqual(await section('live_and_upcoming'), ['live', 'up']);
		assert.deepEqual(await section('past'), ['past']);
	});

	it('reads the channel\'s rows by index, and answers 503 when D1 fails', async () => {
		const t = await setup();
		await t.put('live', { status: 'live' });
		t.db.trace = [];
		await t.ids();
		const query = t.db.trace.find((q) => q.sql.includes('FROM live_stream_metadata WHERE channel_id'));
		assert.match(t.db.plan(query!).join(' '), /SEARCH live_stream_metadata USING INDEX idx_live_stream_meta_channel_status \(channel_id=\?/);
		const down = { prepare: () => { throw new Error('D1_ERROR'); }, batch: async () => { throw new Error('D1_ERROR'); } };
		assert.equal((await t.get(null, '/api/channels/ch1/live', { SEARCH_DB: down })).status, 503);
	});

	it('answers without an index (a local run) with the same rule and order', async () => {
		const t = await setup();
		await t.put('past', ended(t, HOUR));
		await t.put('up', {});
		await t.put('live', { status: 'live', actualStartTime: t.at(-HOUR) });
		await t.put('private', { status: 'live', isPrivate: true });
		const { json } = await t.get(null, '/api/channels/ch1/live', { SEARCH_DB: undefined });
		assert.deepEqual(json.data.map((s: Json) => s.id), ['live', 'up', 'past']);
	});
});

describe('GET /api/channels/:id/live for released apps', () => {
	/** AlUmmahNowAndroid DiscoveryEntity (kotlinx.serialization, no lenient mode) and AlUmmahNowDesktop ParseItem("live") */
	it('has the fields the Android and Desktop apps decode, with the types they decode', async () => {
		const t = await setup();
		await t.put('s1', ended(t, HOUR, { description: 'About', titleLocalized: { en: 'Halqa', ar: 'حلقة' }, thumbnailUrl: 'https://img.example.test/t.jpg', views: 12 }));
		const { json } = await t.get(null, '/api/channels/ch1/live?limit=24');
		assert.deepEqual([typeof json.cursor, json.limit, json.data.length], ['string', 24, 1]);
		const item = json.data[0];
		assert.deepEqual(
			{ id: item.id, title: item.title, titleLocalized: item.titleLocalized, description: item.description, thumbnailUrl: item.thumbnailUrl, channelId: item.channelId, channelName: item.channelName, channelNameLocalized: item.channelNameLocalized, channelAvatarUrl: item.channelAvatarUrl, duration: item.duration, views: item.views, isShort: item.isShort, isLive: item.isLive },
			{ id: 's1', title: 'Stream s1', titleLocalized: { en: 'Halqa', ar: 'حلقة' }, description: 'About', thumbnailUrl: 'https://img.example.test/t.jpg', channelId: 'ch1', channelName: 'Channel', channelNameLocalized: { en: 'Channel', ar: 'قناة' }, channelAvatarUrl: 'https://img.example.test/a.jpg', duration: 3600, views: 12, isShort: false, isLive: true },
		);
		for (const field of ['dateCreated', 'publishedAt']) assert.ok(Number.isFinite(Date.parse(item[field])), field);
		// Kotlin's non-null maps, booleans and numbers refuse null inside them
		for (const field of ['views', 'duration']) assert.ok(Number.isInteger(item[field]), field);
		assert.doesNotMatch(JSON.stringify(json), /secret-key|rtmp:|vod\.m3u8|"sessionId"|"likes"|null/);
	});

	it('a video that only carries the old isLive flag is a video: no app can open it as a stream', async () => {
		const t = await setup();
		await t.env.videos.put('v1', JSON.stringify(videoFixture({ id: 'v1', channelId: 'ch1', userId: 'owner', duration: 900, isLive: true })));
		await t.same(null, [], 'Live');
		const videos = (await t.get(null, '/api/channels/ch1/videos')).json.data.map((v: Json) => v.id);
		assert.deepEqual(videos, ['v1']);
		assert.equal((await t.get(null, '/api/channels/ch1/tabs')).json.counts.videos, 1);
	});
});
