/**
 * An encoder's first segment puts its stream on air. The live host is answered before the API's own request
 * handling, so its write has to reach the live index itself: every list of who is live reads that index.
 * Through the Worker's entry point, with the record the create and start paths store.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index';
import { channelLiveStreams, LIVE_NOW } from '../src/lib/live/channelStreams';
import { selfHostedKey } from '../src/lib/live/providers';
import { insertSession } from '../src/lib/live/store';
import { withSearchSync } from '../src/lib/search/sync';
import { JobsQueue, MemoryBucket, MemoryQueue } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';
import { createSqliteD1 } from './sqlite-d1';

type Json = Record<string, any>;
const HOST = 'live.example.test';
const SESSION = '33333333-2222-4333-8444-555555555555';

describe('a stream started by its encoder', () => {
	beforeEach(() => { (globalThis as any).caches = { default: { match: async () => undefined, put: async () => undefined, delete: async () => true } }; });
	afterEach(() => { delete (globalThis as any).caches; });

	it('is live in the index too, at once', async () => {
		const db = new SqliteD1();
		const pending: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => undefined };
		const raw: Json = { SEARCH_DB: db, NOTIFICATIONS_DB: createSqliteD1(), LIVE_MEDIA: new MemoryBucket(), LIVE_PUBLIC_HOST: HOST, LIVE_INGEST_SECRET: 'synthetic-secret', ADMIN_JOBS_QUEUE: new JobsQueue(), queue: new MemoryQueue() };
		for (const b of ['videos', 'channels', 'profiles', 'playlists', 'community_posts']) raw[b] = new MemoryBucket();
		const env = withSearchSync(raw, ctx) as Json;
		await env.channels.put('ch1', JSON.stringify({ id: 'ch1', userId: 'owner', name: 'Channel' }));
		await insertSession(db as never, { id: SESSION, stream_id: 's1', channel_id: 'ch1', provider: 'selfhosted', provider_ref: SESSION, reason: 'round_robin', preferred: null, seq: 1, failover_from: null, failover_error: null, low_latency: 0, is_test: 0, created_at: Date.now(), playback_url: null, owner_id: 'owner', limit_minutes: null });
		await env.videos.put('livestream:s1', JSON.stringify({ id: 's1', userId: 'owner', channelId: 'ch1', title: 'Stream', status: 'scheduled', isPrivate: false, sessionId: SESSION, dateCreated: new Date().toISOString() }));
		const settle = async () => { while (pending.length) await pending.shift(); };
		await settle();
		const listed = async () => (await channelLiveStreams(raw as never, { channelId: 'ch1', viewer: { manages: false, premieresOn: true }, limit: 10, places: [LIVE_NOW] })).streams.map((s) => s.id);
		assert.deepEqual(await listed(), []);

		const key = await selfHostedKey(raw as never, SESSION, 1);
		const put = async (file: string, body: string) => {
			const res = await worker.fetch!(new Request(`https://${HOST}/ingest/${SESSION}/${key}/v0/${file}`, { method: 'PUT', body }) as never, raw as never, ctx as never);
			assert.equal(res.status, 201, `${file}: ${await res.text()}`);
			await settle();
		};
		await put('init.mp4', 'init');
		await put('seg_0.m4s', 'segment');
		await put('index.m3u8', '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\nseg_0.m4s\n');
		assert.equal((await raw.videos.get('livestream:s1').then((o: any) => o.json())).status, 'live');
		assert.deepEqual(await listed(), ['s1']);
	});
});
