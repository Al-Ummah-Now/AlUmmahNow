/**
 * The first video of a new channel, private: Studio lists and counts it from the moment the upload
 * exists, and as published by the time its uploader is told that it is ready.
 */
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MessageType, ownershipCompleteKey } from '@al-ummah/shared-types';
import { withSearchSync } from '../src/lib/search/sync';
import { syncVideoFromBunny } from '../src/lib/processing/loop';
import { UploadInitiateEndpoint } from '../src/endpoints/video/uploadInitiate';
import { ChannelContentList, ChannelContentSummary } from '../src/endpoints/channel/channelContent';
import { MemoryBucket, MemoryQueue, buildApp } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

function memoryKv() {
	const values = new Map<string, string>();
	return {
		get: async (key: string) => values.get(key) ?? null,
		put: async (key: string, value: string) => void values.set(key, value),
		delete: async (key: string) => void values.delete(key),
	};
}

async function newChannel(encoded: Record<string, unknown>) {
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (init?.method === 'POST' && /\/videos\/?$/.test(url)) return Response.json({ guid: crypto.randomUUID(), status: 0 });
		const id = /\/videos\/([\w-]+)$/.exec(url)?.[1];
		return id ? Response.json({ guid: id, ...encoded }) : Response.json({ items: [], guid: 'collection' });
	}) as typeof fetch;
	const db = new SqliteD1();
	await db.prepare('INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)').bind(ownershipCompleteKey('video'), '1', 1).run();
	const announced: Array<{ type: string; studio: Awaited<ReturnType<typeof studio>> }> = [];
	const background: Promise<unknown>[] = [];
	const env = withSearchSync({
		SEARCH_DB: db,
		videos: new MemoryBucket(),
		channels: new MemoryBucket({ ch1: { id: 'ch1', userId: 'u1', name: 'New' } }),
		global_settings: new MemoryBucket(),
		TUS_SESSIONS: memoryKv(),
		// What Studio answers at the very moment the uploader's notification is handed over
		queue: { send: async (message: { type: string }) => void announced.push({ type: message.type, studio: await studio() }) },
		ADMIN_JOBS_QUEUE: new MemoryQueue(),
		'bunny-stream-key': 'k',
		bunny_stream_library_id: '123',
		bunny_hostname: 'x.b-cdn.net',
	} as never, { waitUntil: (p: Promise<unknown>) => void background.push(p) } as never) as any;
	const app = buildApp((r: any) => {
		r.post('/api/videos/upload/initiate', UploadInitiateEndpoint);
		r.get('/api/channels/:id/content/summary', ChannelContentSummary);
		r.get('/api/channels/:id/content', ChannelContentList);
	}, { userId: 'u1' });

	async function studio() {
		const list = (await (await app.request('/api/channels/ch1/content?status=all', {}, env)).json()) as any;
		const summary = (await (await app.request('/api/channels/ch1/content/summary', {}, env)).json()) as any;
		const { all, processing, published, failed } = summary.result.counts;
		return { list: list.result.items.map((v: any) => v.studioStatus), counts: { all, processing, published, failed } };
	}

	async function upload(): Promise<string> {
		const res = await app.request('/api/videos/upload/initiate', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', channelId: 'ch1' },
			body: JSON.stringify({ title: 'First', fileSize: 1000, mimeType: 'video/mp4', visibility: 'private', isPublic: false }),
		}, env);
		assert.equal(res.status, 200, await res.clone().text());
		return ((await res.json()) as any).result.videoId;
	}

	/** The whole file is there and waits for its encode at Bunny, the only provider it has. */
	async function arrived(id: string) {
		const video = await (await env.videos.get(id)).json();
		const { bunny } = video.media.providers;
		await env.videos.put(id, JSON.stringify({ ...video, uploadStatus: 'processing', media: { ...video.media, providers: { bunny } } }));
	}

	return { env, studio, upload, arrived, announced };
}

const EMPTY = { list: [], counts: { all: 0, processing: 0, published: 0, failed: 0 } };
const PROCESSING = { list: ['processing'], counts: { all: 1, processing: 1, published: 0, failed: 0 } };

describe('the first private upload of a new channel, in Studio', () => {
	it('is processing as soon as it exists, though the empty list was read before, and published when that is announced', async () => {
		const { env, studio, upload, arrived, announced } = await newChannel({ status: 4, encodeProgress: 100, availableResolutions: '360p', length: 34, storageSize: 1000 });
		assert.deepEqual(await studio(), EMPTY);
		const id = await upload();
		assert.deepEqual(await studio(), PROCESSING);
		await arrived(id);
		assert.deepEqual(await studio(), PROCESSING);
		announced.length = 0;
		await syncVideoFromBunny(env, id);
		const ready = announced.filter((m) => m.type === MessageType.VideoProcessingCompleted);
		assert.deepEqual(ready.map((m) => m.studio), [{ list: ['published'], counts: { all: 1, processing: 0, published: 1, failed: 0 } }]);
	});

	it('is failed when that is announced', async () => {
		const { env, studio, upload, arrived, announced } = await newChannel({ status: 5 });
		const id = await upload();
		assert.deepEqual(await studio(), PROCESSING);
		await arrived(id);
		assert.deepEqual(await studio(), PROCESSING);
		announced.length = 0;
		await syncVideoFromBunny(env, id);
		const failed = announced.filter((m) => m.type === MessageType.VideoUploadFailed);
		assert.deepEqual(failed.map((m) => m.studio), [{ list: ['failed'], counts: { all: 1, processing: 0, published: 0, failed: 1 } }]);
	});
});
