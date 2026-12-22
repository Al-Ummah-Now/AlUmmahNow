/**
 * Storage reads and queue messages per request (#864), counted on the in-memory buckets. The numbers
 * in the comments marked "was" were counted by these same tests on the code before the change.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { fromHono } from 'chanfana';
import { LOG_ONLY_MESSAGE_TYPES, MessageType } from '@al-ummah/shared-types';
import { VideosList } from '../src/endpoints/video/videoList';
import { VideoSearch } from '../src/endpoints/video/videoSearch';
import { channelIdMiddleware } from '../src/middleware/auth';
import { videoListInvalidation } from '../src/lib/videoListCache';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { sweepStaleUploads } from '../src/lib/uploads/reaper';
import Queue from '../src/lib/queue';
import { MemoryBucket, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

/** A bucket that remembers which keys were read. */
class CountingBucket extends MemoryBucket {
	reads: string[] = [];
	async get(key: string) {
		this.reads.push(key);
		return super.get(key);
	}
	async head(key: string) {
		this.reads.push(key);
		return super.head(key);
	}
	of(key: string) {
		return this.reads.filter((k) => k === key).length;
	}
}

/** Like index.ts: who is signed in, the active channel of the request, then the endpoint. */
function app(userId: string | null) {
	const hono = new Hono();
	hono.use('*', async (c, next) => {
		if (userId) {
			c.set('auth' as never, { userId, email: `${userId}@test.local`, payload: {} } as never);
			c.set('userId' as never, userId as never);
		}
		await next();
	});
	hono.use('/api/*', channelIdMiddleware);
	hono.use('*', videoListInvalidation);
	const router = fromHono(hono);
	router.get('/api/videos', VideosList);
	router.get('/api/videos/search', VideoSearch);
	router.put('/api/videos/:id', (async (c: any) => c.json({ success: true })) as never);
	return hono;
}

const channel = (id: string, userId: string, more: Record<string, unknown> = {}) => ({ id, name: id, userId, dateCreated: '2026-01-01T00:00:00.000Z', subscribers: [], ...more });

async function world() {
	const videos: Record<string, unknown> = {};
	for (let i = 0; i < 6; i++) videos[`v${i}`] = videoFixture({ id: `v${i}`, title: `Tafsir ${i}`, channelId: 'ch-owner', userId: 'owner', uploadStatus: 'ready' });
	videos.secret = videoFixture({ id: 'secret', title: 'Tafsir secret', channelId: 'ch-owner', userId: 'owner', isPublic: false });
	const env = {
		SEARCH_DB: new SqliteD1(),
		videos: new CountingBucket(videos),
		channels: new CountingBucket({
			'ch-owner': channel('ch-owner', 'owner', { members: [{ userId: 'editor', role: 'editor', addedAt: '2026-01-01T00:00:00.000Z' }] }),
		}),
	};
	await runOwnershipPass(env as never, 'channel', { maxPages: 50 });
	await runOwnershipPass(env as never, 'video', { maxPages: 50 });
	env.videos.reads = [];
	env.channels.reads = [];
	return env;
}
type World = Awaited<ReturnType<typeof world>>;

async function get(env: World, userId: string | null, url: string, channelId?: string) {
	const res = await app(userId).request(url, { headers: channelId ? { channelId } : {} }, env as never);
	const body = (await res.json()) as { data?: Array<{ id: string }> };
	return { status: res.status, ids: (body.data ?? []).map((v) => v.id).sort() };
}

describe('the active channel is read once per request (#864)', () => {
	const ALL = ['secret', 'v0', 'v1', 'v2', 'v3', 'v4', 'v5'];

	it('its own list', async () => {
		const env = await world();
		const res = await get(env, 'owner', '/api/videos?channelId=ch-owner&limit=20', 'ch-owner');
		assert.deepEqual(res.ids, ALL);
		assert.equal(env.channels.of('ch-owner'), 1); // was 3
	});

	it('the general list', async () => {
		const env = await world();
		const res = await get(env, 'owner', '/api/videos?limit=20', 'ch-owner');
		assert.deepEqual(res.ids, ALL);
		assert.equal(env.channels.of('ch-owner'), 1); // was 3
	});

	it('the search', async () => {
		const env = await world();
		// Without the search tables it scans the bucket: the same checks and names of every hit
		const res = await app('owner').request('/api/videos/search?q=Tafsir&limit=20', { headers: { channelId: 'ch-owner' } }, { ...env, SEARCH_DB: undefined } as never);
		assert.equal(res.status, 200);
		assert.ok((await res.text()).includes('"secret"'), 'their private video is found');
		assert.equal(env.channels.of('ch-owner'), 1); // was BEFORE_SEARCH
	});

	it('a role taken away is gone on the very next request, for a read and for a write', async () => {
		const env = await world();
		const mine = '/api/videos?channelId=ch-owner&limit=20';
		assert.deepEqual((await get(env, 'editor', mine, 'ch-owner')).ids, ALL);
		await env.channels.put('ch-owner', JSON.stringify(channel('ch-owner', 'owner')));
		assert.equal((await get(env, 'editor', mine, 'ch-owner')).status, 403);
		assert.equal((await app('editor').request('/api/videos/v1', { method: 'PUT', headers: { channelId: 'ch-owner' } }, env as never)).status, 403);
		assert.equal((await get(env, 'editor', mine)).ids.includes('secret'), false);
	});

	it('a channel handed to someone else is refused to its old owner on the very next request', async () => {
		const env = await world();
		assert.equal((await get(env, 'owner', '/api/videos?channelId=ch-owner', 'ch-owner')).status, 200);
		await env.channels.put('ch-owner', JSON.stringify(channel('ch-owner', 'someone')));
		assert.equal((await get(env, 'owner', '/api/videos?channelId=ch-owner', 'ch-owner')).status, 403);
	});
});

describe('the general first page for signed-in viewers (#864)', () => {
	const g = globalThis as unknown as { caches?: unknown };
	let saved: unknown;
	beforeEach(() => {
		saved = g.caches;
		const entries = new Map<string, string>();
		g.caches = {
			default: {
				match: async (url: string) => (entries.has(url) ? new Response(entries.get(url)) : undefined),
				put: async (url: string, res: Response) => void entries.set(url, await res.text()),
				delete: async (url: string) => entries.delete(url),
			},
		};
	});
	afterEach(() => {
		g.caches = saved;
	});
	const PUBLIC = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5'];
	const URL = '/api/videos?limit=20';

	it('a viewer with nothing of their own shares the visitors\' cached page', async () => {
		const env = await world();
		assert.deepEqual((await get(env, null, URL)).ids, PUBLIC);
		env.videos.reads = [];
		env.channels.reads = [];
		env.SEARCH_DB.queries = 0;
		assert.deepEqual((await get(env, 'viewer', URL)).ids, PUBLIC);
		assert.equal(env.videos.reads.length, 0); // was 6, one per video
		assert.equal(env.channels.reads.length, 0); // was 1
		assert.equal(env.SEARCH_DB.queries, 1, 'whether they own or manage anything'); // was 3
	});

	it('an owner sees their private video, and it never reaches the page others get', async () => {
		const env = await world();
		assert.equal((await get(env, 'owner', URL)).ids.includes('secret'), true);
		assert.deepEqual((await get(env, 'viewer', URL)).ids, PUBLIC);
		assert.deepEqual((await get(env, null, URL)).ids, PUBLIC);
		assert.equal((await get(env, 'owner', URL)).ids.includes('secret'), true, 'nor do they get the shared page');
	});

	it('a channel member, and anyone while the index cannot answer, is not served the shared page', async () => {
		const env = await world();
		await get(env, null, URL);
		for (const [who, broken] of [['editor', false], ['viewer', true]] as const) {
			env.videos.reads = [];
			const db = env.SEARCH_DB;
			const e = broken ? { ...env, SEARCH_DB: undefined } : env;
			assert.equal((await get(e as never, who, URL)).status, 200);
			assert.ok(env.videos.reads.length > 0, who);
			env.SEARCH_DB = db;
		}
	});
});

describe('the upload sweep reads only unfinished uploads (#864)', () => {
	const NOW = new Date('2026-11-10T12:00:00.000Z');
	const old = '2026-11-09T00:00:00.000Z';
	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});
	const guid = (n: number) => `${String(n).padStart(8, '0')}-2222-4333-8444-555555555555`;

	/** 200 published videos in Bunny and one abandoned upload; one Bunny entry has no record. */
	async function site(index: 'complete' | 'unfinished') {
		const videos: Record<string, unknown> = {};
		for (let i = 0; i < 200; i++) videos[guid(i)] = videoFixture({ id: guid(i), uploadStatus: 'ready' });
		videos.stale = videoFixture({ id: 'stale', uploadStatus: 'uploading', fileSize: 1000, dateCreated: old, dateModified: old, uploadFingerprint: 'fp', tusUpload: { sessionId: 's', bunnyUploadUrl: 'https://video.bunnycdn.com/tusupload/x', fileSize: 1000, createdAt: old } });
		// Bunny calls 50 of them created but never finished (status 0), the only ones the sweep doubts
		const listed = [...Array.from({ length: 50 }, (_, i) => guid(i)), guid(999)].map((g) => ({ guid: g, title: 'Video', status: 0, dateUploaded: old }));
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const page = Number(/[?&]page=(\d+)/.exec(String(input))?.[1] ?? 1);
			return Response.json({ totalItems: listed.length, items: page === 1 ? listed : [] });
		}) as typeof fetch;
		const sent: Array<{ target: string; videoId: string }> = [];
		const env = {
			SEARCH_DB: new SqliteD1(),
			videos: new CountingBucket(videos),
			channels: new MemoryBucket(),
			global_settings: new MemoryBucket(),
			PROCESSING_CHECK_QUEUE: { send: async (body: { target: string; videoId: string }) => void sent.push(body) },
			'bunny-stream-key': 'key',
			bunny_stream_library_id: '400189',
			bunny_hostname: 'vz-test.b-cdn.net',
			BUNNY_NAME_PREFIX: '',
		};
		if (index === 'complete') await runOwnershipPass(env as never, 'video', { maxPages: 50 });
		env.videos.reads = [];
		return { env, sent };
	}
	const FOUND = ['abandoned:stale', `orphan:${guid(999)}`];

	it('by the index', async () => {
		const { env, sent } = await site('complete');
		const stats = await sweepStaleUploads(env as never, { now: NOW });
		assert.deepEqual(sent.map((m) => `${m.target}:${m.videoId}`).sort(), FOUND);
		assert.equal(stats.recordsScanned, 1);
		// The abandoned upload and the Bunny entry without a record (looked up twice): the
		// bucket has the last word on both
		assert.deepEqual([...env.videos.reads].sort(), [guid(999), guid(999), 'stale']); // was 253: every video of the site, then every doubted one
	});

	it('reads the whole bucket while the index is not complete, and finds the same', async () => {
		const { env, sent } = await site('unfinished');
		const stats = await sweepStaleUploads(env as never, { now: NOW });
		assert.deepEqual(sent.map((m) => `${m.target}:${m.videoId}`).sort(), FOUND);
		assert.equal(stats.recordsScanned, 201);
	});
});

describe('messages the processor would only log are not queued (#864)', () => {
	it('send, sendMessage and sendBatch', async () => {
		const sent: number[] = [];
		const queue = new Queue({
			send: async (m: { type: number }) => void sent.push(m.type),
			sendBatch: async (all: Array<{ body: string }>) => void sent.push(...all.map((m) => JSON.parse(m.body).type)),
		} as never);
		const message = (type: MessageType) => ({ id: 'm', type, payload: {}, timestamp: 1 });
		for (const type of LOG_ONLY_MESSAGE_TYPES) {
			await queue.send(type, {});
			await queue.sendMessage(message(type));
		}
		await queue.sendBatch([message(MessageType.VideoLike)]);
		assert.deepEqual(sent, []);
		await queue.sendBatch([message(MessageType.VideoLike), message(MessageType.VideoView)]);
		await queue.send(MessageType.ChannelUpdate, {});
		assert.deepEqual(sent, [MessageType.VideoView, MessageType.ChannelUpdate]);
	});
});
