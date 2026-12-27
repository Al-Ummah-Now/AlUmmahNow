/**
 * Who is live, as the home page, the search page and the subscriptions feed ask (GET /api/live-streams with
 * status=live, q and subscribed), and the hourly upkeep that corrects a stream which went on air before a start
 * by an encoder reached the index.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches } from '@al-ummah/shared-types';
import { LiveStreamsList } from '../src/endpoints/live/liveStreamsList';
import { getJob } from '../src/lib/admin/jobs';
import { channelLiveStreams, LIVE_NOW } from '../src/lib/live/channelStreams';
import { maintainLiveMetadata } from '../src/lib/live/metadata';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { runOwnershipRebuildStep } from '../src/lib/search/ownershipRebuild';
import { withSearchSync } from '../src/lib/search/sync';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Json = Record<string, any>;

beforeEach(() => forgetFeatureSwitches());

async function setup() {
	const db = new SqliteD1();
	const raw: Json = { SEARCH_DB: db, NOTIFICATIONS_DB: createSqliteD1(), ADMIN_JOBS_QUEUE: new JobsQueue(), queue: new MemoryQueue() };
	for (const b of ['videos', 'channels', 'profiles', 'playlists', 'community_posts']) raw[b] = new MemoryBucket();
	const env = withSearchSync(raw, { waitUntil: () => undefined }) as Json;
	await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'owner', name: 'Masjid', nameLocalized: { en: 'Masjid', ar: 'المسجد' } }));
	await env.channels.put('ch2', JSON.stringify({ id: 'ch2', userId: 'other', name: 'Lessons' }));
	await env.profiles.put('viewer', JSON.stringify({ id: 'viewer', subscribedTo: ['ch1'] }));
	await env.profiles.put('owner', JSON.stringify({ id: 'owner', subscribedTo: ['ch1', 'ch2'] }));
	const record = (id: string, over: Json = {}) => JSON.stringify({
		id, title: `Stream ${id}`, userId: 'owner', channelId: 'ch1', status: 'live', isPrivate: false, currentViewers: 0, tags: [], likes: [], dislikes: [], comments: [],
		dateCreated: '2026-12-20T10:00:00.000Z', dateModified: '2026-12-20T10:00:00.000Z', actualStartTime: '2026-12-20T10:05:00.000Z', ...over,
	});
	const put = (id: string, over: Json = {}) => env.videos.put(`livestream:${id}`, record(id, over));
	const get = async (query: string, userId?: string) => {
		const res = await buildApp((r) => r.get('/api/live-streams', LiveStreamsList), userId ? { userId } : null).request(`/api/live-streams?${query}`, {}, env as never);
		return { status: res.status, json: (await res.json()) as Json };
	};
	const ids = async (query: string, userId?: string) => {
		const { status, json } = await get(query, userId);
		assert.equal(status, 200, JSON.stringify(json));
		return (json.result.data as Json[]).map((s) => s.id).sort();
	};
	return { db, raw, env, record, put, get, ids };
}

describe('who is live, by words', () => {
	it('matches the title, description, tags and channel as the search does, on air and public only', async () => {
		const t = await setup();
		await t.put('fajr', { title: 'Fajr prayer', description: 'From the main hall', tags: ['quran'] });
		await t.put('tafsir', { title: 'درس التفسير', channelId: 'ch2', userId: 'other' });
		await t.put('hidden', { title: 'Fajr hidden', isHidden: true });
		await t.put('private', { title: 'Fajr private', isPrivate: true });
		await t.put('over', { title: 'Fajr yesterday', status: 'ended' });
		await t.put('later', { title: 'Fajr tomorrow', status: 'scheduled' });
		assert.deepEqual(await t.ids('status=live&q=fajr'), ['fajr']);
		assert.deepEqual(await t.ids('status=live&q=fajr%20pray'), ['fajr'], 'every word, by its start');
		assert.deepEqual(await t.ids('status=live&q=fajr%20tafsir'), []);
		assert.deepEqual(await t.ids('status=live&q=hall'), ['fajr'], 'description');
		assert.deepEqual(await t.ids('status=live&q=quran'), ['fajr'], 'tags');
		assert.deepEqual(await t.ids(`status=live&q=${encodeURIComponent('مسجد')}`), ['fajr'], 'the channel, in its other language and without the article');
		assert.deepEqual(await t.ids(`status=live&q=${encodeURIComponent('تفسير')}`), ['tafsir']);
		assert.equal((await t.get('q=fajr')).status, 400);
	});

	it('names each stream\'s channel, in every language it has', async () => {
		const t = await setup();
		await t.put('a');
		const [stream] = (await t.get('status=live')).json.result.data as Json[];
		assert.equal(stream.channelName, 'Masjid');
		assert.deepEqual(stream.channelNameLocalized, { en: 'Masjid', ar: 'المسجد' });
	});
});

describe('who is live, of the member\'s subscriptions', () => {
	it('lists the public ones of the channels they follow, their own channel\'s too', async () => {
		const t = await setup();
		await t.put('a');
		await t.put('b', { channelId: 'ch2', userId: 'other' });
		await t.put('private', { isPrivate: true });
		await t.put('hidden', { isHidden: true });
		assert.deepEqual(await t.ids('status=live&subscribed=true', 'viewer'), ['a']);
		assert.deepEqual(await t.ids('status=live&subscribed=true', 'owner'), ['a', 'b']);
		assert.deepEqual(await t.ids('status=live&subscribed=true', 'nobody'), []);
		assert.equal((await t.get('status=live&subscribed=true')).status, 401);
		assert.equal((await t.get('subscribed=true', 'viewer')).status, 400);
	});
});

describe('a stream that went on air before its start reached the index', () => {
	it('is listed once the hourly upkeep has rebuilt the index, and one that is over is not', async () => {
		const t = await setup();
		// As it was: created through the API (indexed), then started by its encoder with a write the index never saw
		for (const id of ['onair', 'over']) await t.put(id, { status: 'scheduled', actualStartTime: undefined });
		await runOwnershipPass(t.raw as never, 'stream');
		await new Promise((r) => setTimeout(r, 5));
		await t.raw.videos.put('livestream:onair', t.record('onair'));
		await t.raw.videos.put('livestream:over', t.record('over', { status: 'ended', actualEndTime: '2026-12-20T11:00:00.000Z', vodUrl: 'https://live.example.test/vod.m3u8' }));
		const rows = () => (t.db.db.prepare("SELECT o.id, o.status, m.status AS meta FROM content_ownership o JOIN live_stream_metadata m ON m.stream_id = o.id WHERE o.kind = 'stream' ORDER BY o.id").all() as Json[]).map((r) => [r.id, r.status, r.meta]);
		assert.deepEqual(rows(), [['onair', 'scheduled', 'scheduled'], ['over', 'scheduled', 'scheduled']]);
		assert.deepEqual(await t.ids('status=live'), [], 'missing from every list');

		assert.equal((await maintainLiveMetadata(t.raw as never)).hydration, true);
		const { id } = t.db.db.prepare("SELECT id FROM admin_jobs WHERE kind = 'search.rebuild-ownership'").get() as { id: string };
		const step = await runOwnershipRebuildStep(t.raw as never, (await getJob(t.raw as never, id))!);
		assert.equal(step.done, true);

		assert.deepEqual(rows(), [['onair', 'live', 'live'], ['over', 'ended', 'ended']]);
		assert.deepEqual(await t.ids('status=live'), ['onair']);
		assert.deepEqual((await channelLiveStreams(t.raw as never, { channelId: 'ch1', viewer: { manages: false, premieresOn: true }, limit: 10, places: [LIVE_NOW] })).streams.map((s) => s.id), ['onair']);
	});
});
