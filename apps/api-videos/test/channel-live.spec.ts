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
import { LiveStreamUpdate } from '../src/endpoints/live/liveStreamUpdate';
import { LiveStreamsList } from '../src/endpoints/live/liveStreamsList';
import { getJob } from '../src/lib/admin/jobs';
import { maintainLiveMetadata } from '../src/lib/live/metadata';
import { markStreamEnded, markStreamLive, showLiveSessions } from '../src/lib/live/streams';
import { populateSectionContent } from '../src/lib/channelSectionPopulator';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { runOwnershipRebuildStep } from '../src/lib/search/ownershipRebuild';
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
		// Its team is told what became of it: never started ones after the upcoming, then what was on air
		await t.same('owner', ['no-time', 'stale', 'no-recording'], 'owner');
		const items = (await t.get('owner', '/api/channels/ch1/live')).json.data as Json[];
		assert.deepEqual(items.map((s) => [s.liveStream.notStarted, s.liveStream.noRecording]), [[true, undefined], [true, undefined], [undefined, true]]);
		await t.put('late', { scheduledStartTime: t.at(-HOUR) });
		await t.same(null, ['late'], 'an hour late is still upcoming');
		await t.same('owner', ['late', 'no-time', 'stale', 'no-recording'], 'after the upcoming ones');
		for (const limit of [1, 2]) {
			const first = (await t.get('owner', `/api/channels/ch1/live?limit=${limit}`)).json;
			assert.deepEqual([...first.data, ...(await t.get('owner', `/api/channels/ch1/live?limit=10&cursor=${encodeURIComponent(first.cursor)}`)).json.data].map((s: Json) => s.id), ['late', 'no-time', 'stale', 'no-recording'], `after a page of ${limit}`);
		}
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

describe('a private stream, for its team', () => {
	const team = ['owner', 'admin'];
	const others = [null, 'stranger', 'editor', 'moderator'];
	const session = (t: { db: SqliteD1 }, status: string, id = 'session', streamId = 'p') =>
		t.db.db.prepare("INSERT INTO live_sessions (id, stream_id, channel_id, provider, reason, status, created_at) VALUES (?, ?, 'ch1', 'bunny', 'default', ?, ?)").run(id, streamId, status, Date.now());
	/** Announcements of a start to subscribers; other messages (a changed stream) don't count */
	const told = (t: { raw: Json }) => (t.raw.queue as MemoryQueue).messages.filter((m) => JSON.stringify(m).includes('live_started')).length;

	it('is there from the moment it is made: not started, live, ended, recorded; and for nobody else', async () => {
		const t = await setup();
		const all = async (state: Json) => {
			for (const id of team) {
				await t.same(id, ['p'], `${id}: ${JSON.stringify(state)}`);
				const item = (await t.get(id, '/api/channels/ch1/live')).json.data[0];
				assert.equal(item.isPublic, false);
				assert.deepEqual({ status: item.liveStream.status, notStarted: item.liveStream.notStarted, noRecording: item.liveStream.noRecording }, { notStarted: undefined, noRecording: undefined, ...state });
			}
			for (const id of others) await t.same(id, [], `${id}: ${JSON.stringify(state)}`);
		};
		await t.put('p', { isPrivate: true, scheduledStartTime: undefined });
		await all({ status: 'scheduled', notStarted: true });
		await markStreamLive(t.env as never, 'p');
		await all({ status: 'live' });
		await markStreamEnded(t.env as never, 'p', null);
		await all({ status: 'ended', noRecording: true });
		await markStreamEnded(t.env as never, 'p', { id: 'session', vod_url: VOD } as never);
		await all({ status: 'ended' });
	});

	it('is live within a minute of its encoder, when only its session knows, and nobody is told of it', async () => {
		const t = await setup();
		await t.put('p', { isPrivate: true, scheduledStartTime: undefined });
		session(t, 'live');
		assert.equal(await showLiveSessions(t.env as never), 1);
		assert.equal((await t.get('owner', '/api/channels/ch1/live?active=true')).json.data[0].id, 'p');
		await t.same(null, [], 'visitor');
		assert.equal(told(t), 0);
		assert.equal(await showLiveSessions(t.env as never), 0, 'once');
		// A public one is announced: the count above looks at the right place
		await t.put('open', { scheduledStartTime: undefined, sessionId: 's-open' });
		session(t, 'live', 's-open', 'open');
		await showLiveSessions(t.env as never);
		assert.equal(told(t), 1);
	});

	it('is shown when the record says live and the index does not, as streams of the old code', async () => {
		const t = await setup();
		await t.put('p', { isPrivate: true, status: 'live', actualStartTime: t.at(-HOUR) });
		await t.put('open', { status: 'live', actualStartTime: t.at(-HOUR), sessionId: 's-open' });
		t.db.db.prepare("UPDATE live_stream_metadata SET status = 'scheduled', started_at = NULL, scheduled_start_at = NULL").run();
		session(t, 'live');
		session(t, 'live', 's-open', 'open');
		await t.same(null, [], 'before');
		assert.equal(await showLiveSessions(t.env as never), 2);
		await t.same(null, ['open'], 'visitor');
		assert.deepEqual((await t.ids('owner', '?active=true')).sort(), ['open', 'p']);
		assert.equal(told(t), 0, 'it had started already');
	});

	it('opened to everyone while live it is listed at once and announced once; closed again it is gone', async () => {
		const t = await setup();
		await t.put('p', { isPrivate: true, status: 'live', actualStartTime: t.at(-HOUR) });
		const patch = async (userId: string, body: Json) => (await buildApp((r) => r.patch('/api/live-streams/:id', LiveStreamUpdate), { userId })
			.request('/api/live-streams/p', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, t.env)).status;
		assert.equal(await patch('stranger', { isPrivate: false }), 403);
		assert.equal(await patch('owner', { title: 'Another title' }), 200);
		assert.equal(told(t), 0, 'still private');
		assert.equal(await patch('owner', { isPrivate: false }), 200);
		await t.same(null, ['p'], 'visitor');
		assert.equal(told(t), 1);
		assert.equal(await patch('owner', { title: 'One more' }), 200);
		assert.equal(told(t), 1);
		assert.equal(await patch('owner', { isPrivate: true }), 200);
		await t.same(null, [], 'visitor, closed');
		await t.same('owner', ['p'], 'owner, closed');
	});

	it('a session that is not the stream\'s own starts nothing', async () => {
		const t = await setup();
		await t.put('p', { scheduledStartTime: undefined, sessionId: 'newer' });
		session(t, 'live');
		await showLiveSessions(t.env as never);
		assert.deepEqual(await t.ids(null), []);
	});

	it('a recording the old code did not note is there at once for its team, and for everyone after the hourly run', async () => {
		const t = await setup();
		await t.put('p', ended(t, HOUR, { isPrivate: true }));
		await t.put('open', ended(t, 2 * HOUR));
		await runOwnershipPass(t.raw as never, 'stream');
		const rows = () => (t.db.db.prepare('SELECT stream_id, has_recording, source_version FROM live_stream_metadata ORDER BY stream_id').all() as Json[]).map((r) => ({ ...r }));
		const right = rows();
		assert.deepEqual(right.map((r) => r.has_recording), [1, 1]);
		// The old code's rows: the same version, the column never filled
		t.db.db.prepare('UPDATE live_stream_metadata SET has_recording = 0').run();
		await t.same('owner', ['p', 'open'], 'its team, before');
		assert.equal((await t.get('owner', '/api/channels/ch1/live')).json.data[0].liveStream.noRecording, undefined, 'read from its record');
		await t.same(null, [], 'visitor, before');

		assert.equal((await maintainLiveMetadata(t.raw as never)).hydration, true);
		const { id } = t.db.db.prepare("SELECT id FROM admin_jobs WHERE kind = 'search.rebuild-ownership'").get() as { id: string };
		assert.equal((await runOwnershipRebuildStep(t.raw as never, (await getJob(t.raw as never, id))!)).done, true);
		assert.deepEqual(rows(), right, 'filled at the same source_version');
		await t.same(null, ['open'], 'visitor, after');
		await t.same('owner', ['p', 'open'], 'its team, after');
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
