/**
 * Ingest through the providers (docs/media-delivery/PROVIDERS.md §IDs, §Ingest): our own video ids,
 * the Bunny GUID kept as a ref, R2-only uploads through our own TUS target to a ready, published
 * video, and every path that used to treat the video id as Bunny's id. Bunny is a stubbed fetch
 * that fails the test when an R2-only upload reaches it.
 */
import { readProgress } from '../src/lib/uploads/progress';
import { SqliteD1 } from './search-sqlite-d1';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { DEFAULT_MEDIA_SETTINGS, mediaFileToken, originalManifestKey, verifyMediaToken, type TranscodeJobMessage, type TranscodeResult } from '@al-ummah/shared-types';
import { createTusRouter, clearTusSessionCache, TusUploadGate } from '../src/endpoints/video/tus/tusProxy';
import { planIngest, uploadsToBunny } from '../src/lib/media/ingest';
import { initialMedia, readRecordByBunnyGuid, recordProviderRef, videoIdForRef } from '../src/lib/media/refs';
import { clearMediaSettingsCache, saveMediaSettings } from '../src/lib/media/settings';
import { applyJobEvent, clearDeliverySettingsCache, enqueueTranscode, purgeVideoMedia } from '../src/lib/media/r2-delivery';
import { MAX_R2_PATCH_BYTES, R2_TUS_CHUNK_BYTES, r2UploadOffset } from '../src/lib/media/r2-tus';
import { sweepOriginals } from '../src/lib/media/originals';
import { signBunnyUrlsInText } from '../src/lib/bunny-signing';
import { signMediaFramesInText } from '../src/lib/media/frame-signing';
import { storeCustomThumbnail, r2ThumbnailPrefix } from '../src/lib/thumbnail/store';
import { isR2FrameOf, isR2ThumbnailOf } from '../src/lib/thumbnail/shape';
import { checkReusable, issueTusSession } from '../src/lib/uploads/placeholder';
import { fetchTusOffset } from '../src/lib/uploads/reaper';
import { playlistLocation, readEncodedSize } from '../src/lib/video-format/job';
import { SqliteD1 } from './search-sqlite-d1';
import { MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { cleanPicture } from '../src/lib/media/clean-picture';
import { jpeg } from './pictures';

(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() {
		return new TransformStream();
	}
};

const ID = '912859ed-e618-4d04-8438-874a74a251dd';
const GUID = '0d6e7a1c-3b5f-4e8a-9c2d-1f4b6a8e0c3d';
const OTHER = '5b1f0c9e-2a3d-4e7f-8a1b-6c2d3e4f5a6b';
const BUNNY_HOST = 'vz-cb79844a-c5d.b-cdn.net';
const MEDIA_HOST = 'media.qa.alummahnow.net';
const CHUNK = 1024;
const SIZE = 3 * CHUNK;

const R2_ONLY = {
	...DEFAULT_MEDIA_SETTINGS,
	ingest: ['r2'],
	playback: { ...DEFAULT_MEDIA_SETTINGS.playback, strategy: 'priority', order: ['r2', 'bunny'] },
	thumbnails: { store: 'r2' },
};

const RESULT: TranscodeResult = {
	rungs: [{ name: '720p', width: 1280, height: 720, maxrate: 2500000, bytes: 10, segments: 1 }],
	objects: 5,
	bytes: 100,
	durationSeconds: 42,
	source: { width: 1280, height: 720, durationSeconds: 42, bytes: SIZE, hasAudio: true },
	timings: { downloadMs: 1, transcodeMs: 2, uploadMs: 3, totalMs: 6 },
	thumbnail: 'thumb.jpg',
};

/** Byte-exact bucket with prefix listing (originals, media). */
class Bucket {
	store = new Map<string, Uint8Array>();
	meta = new Map<string, unknown>();
	/** Prefixes listed and keys asked with HEAD, in order (Class A vs Class B) */
	lists: string[] = [];
	heads: string[] = [];
	async put(key: string, value: ReadableStream | ArrayBuffer | string, options?: { httpMetadata?: unknown; onlyIf?: { etagDoesNotMatch?: string } }) {
		const bytes = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
		// R2: a create-only write over an existing object stores nothing and answers null
		if (options?.onlyIf?.etagDoesNotMatch === '*' && this.store.has(key)) return null;
		this.store.set(key, bytes);
		this.meta.set(key, options?.httpMetadata);
		return { key };
	}
	async get(key: string) {
		const v = this.store.get(key);
		return v ? { key, body: new Response(v).body, json: async () => JSON.parse(new TextDecoder().decode(v)) } : null;
	}
	async head(key: string) {
		this.heads.push(key);
		const v = this.store.get(key);
		return v ? { key, size: v.length } : null;
	}
	async delete(keys: string | string[]) {
		for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
	}
	async list(o: { prefix?: string } = {}) {
		this.lists.push(o.prefix ?? '');
		const keys = [...this.store.keys()].filter((k) => !o.prefix || k.startsWith(o.prefix)).sort();
		return { objects: keys.map((key) => ({ key, size: this.store.get(key)!.length, uploaded: new Date() })), truncated: false, cursor: undefined };
	}
}

function kv() {
	const data = new Map<string, string>();
	return { data, get: async (k: string) => data.get(k) ?? null, put: async (k: string, v: string) => void data.set(k, v), delete: async (k: string) => void data.delete(k) };
}

const realFetch = globalThis.fetch;
let bunnyCalls: string[] = [];
beforeEach(() => {
	bunnyCalls = [];
	clearMediaSettingsCache();
	clearDeliverySettingsCache();
	clearTusSessionCache();
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		bunnyCalls.push(`${init?.method ?? 'GET'} ${url}`);
		return new Response('{}', { status: 200 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

function env(extra: Record<string, unknown> = {}) {
	return {
		videos: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		TUS_SESSIONS: kv(),
		queue: new MemoryQueue(),
		TRANSCODE_QUEUE: new MemoryQueue(),
		PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		MEDIA: new Bucket(),
		MEDIA_PRIVATE: new Bucket(),
		MEDIA_ORIGINALS: new Bucket(),
		SEARCH_DB: new SqliteD1(),
		MEDIA_PUBLIC_HOST: MEDIA_HOST,
		MEDIA_SIGN_KEY: 'sign-key',
		bunny_hostname: BUNNY_HOST,
		'bunny-stream-key': 'k',
		bunny_stream_library_id: '123',
		...extra,
	};
}

describe('our ids, Bunny GUID as a ref', () => {
	it('default settings: our own id, Bunny created once with its GUID as the ref, R2 pending beside it', async () => {
		const e = env();
		let created = 0;
		const plan = await planIngest(e as never, 'ch1', async () => {
			created++;
			return { guid: GUID, libraryId: 123 };
		});
		assert.equal(created, 1);
		assert.notEqual(plan.videoId, GUID);
		assert.match(plan.videoId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'same shape as a Bunny GUID');
		assert.deepEqual(plan.targets, ['bunny', 'r2']);
		assert.equal(plan.media.providers.bunny?.ref, GUID);
		assert.equal(plan.media.providers.bunny?.libraryId, 123);
		assert.equal(plan.media.providers.r2?.ref, plan.videoId);
		assert.equal(await videoIdForRef(e as never, 'bunny', GUID), plan.videoId, 'the GUID maps back to our id');
	});

	it('Bunny off for ingest: Bunny is never called and the video names R2 alone', async () => {
		const e = env();
		await saveMediaSettings(e as never, R2_ONLY, 'admin-1');
		const plan = await planIngest(e as never, 'ch1', async () => assert.fail('Bunny must not be created'));
		assert.deepEqual(plan.targets, ['r2']);
		assert.equal(plan.bunny, null);
		assert.deepEqual(Object.keys(plan.media.providers), ['r2']);
		assert.equal(uploadsToBunny({ media: plan.media }), false);
		assert.equal(uploadsToBunny({}), true, 'a legacy row (no media) uploads to Bunny as before');
	});

	it('a channel override sends one channel R2-only while the rest stays on Bunny', async () => {
		const e = env();
		await saveMediaSettings(e as never, { ...DEFAULT_MEDIA_SETTINGS, playback: { ...DEFAULT_MEDIA_SETTINGS.playback, order: ['bunny', 'r2'] }, channels: { chR2: { ingest: ['r2'] } } }, 'admin-1');
		const r2 = await planIngest(e as never, 'chR2', async () => assert.fail('no Bunny for this channel'));
		assert.deepEqual(r2.targets, ['r2']);
		const other = await planIngest(e as never, 'ch1', async () => ({ guid: GUID, libraryId: 123 }));
		assert.deepEqual(other.targets, ['bunny', 'r2']);
	});

	it('a record is found from its Bunny GUID (new videos) and from its id (legacy, GUID = id)', async () => {
		const e = env();
		await e.videos.put(ID, JSON.stringify({ id: ID, media: initialMedia(['bunny'], { videoId: ID, bunnyGuid: GUID }) }));
		await e.videos.put(OTHER, JSON.stringify({ id: OTHER }));
		await recordProviderRef(e as never, 'bunny', GUID, ID);
		assert.equal((await readRecordByBunnyGuid(e as never, GUID))?.id, ID);
		assert.equal((await readRecordByBunnyGuid(e as never, OTHER))?.id, OTHER);
		assert.equal(await readRecordByBunnyGuid(e as never, '11111111-2222-4333-8444-555555555555'), null);
	});
});

/** An R2-only record and its TUS session, as initiate leaves them. */
async function r2Upload(e: ReturnType<typeof env>) {
	await saveMediaSettings(e as never, R2_ONLY, 'admin-1');
	await e.videos.put(ID, JSON.stringify(videoFixture({
		id: ID, userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: SIZE, isPublic: true,
		media: initialMedia(['r2'], { videoId: ID }),
	})));
	e.TUS_SESSIONS.data.set('tus:session:s1', JSON.stringify({
		videoId: ID, userId: 'alice', channelId: 'ch', tusEndpoint: 'https://video.bunnycdn.com/tusupload',
		tusHeaders: {}, expiresAt: '2099-01-01T00:00:00.000Z',
	}));
	const app = new Hono();
	app.use('*', async (c, next) => {
		c.set('userId' as never, 'alice' as never);
		c.set('auth' as never, { userId: 'alice' } as never);
		await next();
	});
	app.route('/api/videos/tus', createTusRouter());
	const request = (path: string, init: RequestInit) => app.request(path, init, e);
	const post = (length = SIZE) => request('/api/videos/tus', {
		method: 'POST',
		headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(length), 'Upload-Metadata': `tusSessionId ${btoa('s1')}` },
	});
	const patch = (id: string, offset: number, bytes = CHUNK) => request(`/api/videos/tus/${id}`, {
		method: 'PATCH',
		body: new Uint8Array(bytes).fill(offset / CHUNK + 1),
		headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(bytes), 'Tus-Resumable': '1.0.0' },
	});
	const head = (id: string) => request(`/api/videos/tus/${id}`, { method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0' } });
	const del = (id: string) => request(`/api/videos/tus/${id}`, { method: 'DELETE', headers: { 'Tus-Resumable': '1.0.0' } });
	return { request, post, patch, head, del };
}

describe('R2-only upload through our own TUS target', () => {
	it('answers busy to a HEAD and a second PATCH while the first original part cannot be committed', async () => {
		let entered!: () => void;
		let commit!: () => void;
		const writing = new Promise<void>(resolve => { entered = resolve; });
		const finishWrite = new Promise<void>(resolve => { commit = resolve; });
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e, 50);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const put = e.MEDIA_ORIGINALS.put.bind(e.MEDIA_ORIGINALS);
		e.MEDIA_ORIGINALS.put = async (key, body, options) => {
			const bytes = await new Response(body as BodyInit).arrayBuffer();
			entered();
			await finishWrite;
			return put(key, bytes, options);
		};
		const t = await r2Upload(e);
		const created = await t.post();
		assert.equal(created.status, 201, await created.clone().text());
		const id = created.headers.get('Location')!.split('/').pop()!;
		const first = t.patch(id, 0);
		await writing;
		try {
			const head = await t.head(id);
			assert.equal(head.status, 423);
			assert.equal(head.headers.get('Upload-Offset'), null);
			assert.equal((await t.patch(id, 0)).status, 423);
		} finally {
			commit();
			assert.equal((await first).status, 204);
		}
		assert.equal((await t.head(id)).headers.get('Upload-Offset'), String(CHUNK));
		assert.equal((await t.patch(id, CHUNK)).status, 204);
	});

	it('a HEAD that comes while the last chunk is stored waits, and answers the offset behind it', async () => {
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const t = await r2Upload(e);
		const id = (await t.post()).headers.get('Location')!.split('/').pop()!;
		const put = e.MEDIA_ORIGINALS.put.bind(e.MEDIA_ORIGINALS);
		let writing!: () => void;
		const started = new Promise<void>((resolve) => { writing = resolve; });
		e.MEDIA_ORIGINALS.put = async (key, body, options) => {
			writing();
			await new Promise((resolve) => setTimeout(resolve, 50));
			return put(key, body, options);
		};
		const first = t.patch(id, 0);
		await started;
		const head = await t.head(id);
		assert.deepEqual([head.status, head.headers.get('Upload-Offset')], [200, String(CHUNK)]);
		assert.equal((await first).status, 204);
	});

	it('the upload that the gate finishes has its new version in the index', async () => {
		const e = env();
		const waiting: Promise<unknown>[] = [];
		const gate = new TusUploadGate({ waitUntil: (p: Promise<unknown>) => void waiting.push(p) } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const t = await r2Upload(e);
		const id = (await t.post()).headers.get('Location')!.split('/').pop()!;
		for (let offset = 0; offset < SIZE; offset += CHUNK) assert.equal((await t.patch(id, offset)).status, 204);
		for (let p; (p = waiting.shift()); ) await p;
		const record = JSON.parse(e.videos.store.get(ID)!);
		assert.equal(record.uploadStatus, 'processing');
		const row = e.SEARCH_DB.db.prepare("SELECT source_version, upload_status FROM content_ownership WHERE kind = 'video' AND id = ?").get(ID);
		assert.deepEqual({ ...row }, { source_version: e.videos.uploaded.get(ID)!.getTime(), upload_status: 'processing' });
	});

	it('a lost connection to the upload gate answers retry-later, never an unhandled 500 (#2201)', async () => {
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		let lose = 0;
		const calls: string[] = [];
		const flaky = {
			fetch: (request: Request) => {
				calls.push(request.method);
				if (lose > 0) {
					lose--;
					return Promise.reject(new Error('Network connection lost.'));
				}
				return gate.fetch(request);
			},
		};
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => flaky } });
		const t = await r2Upload(e);
		const created = await t.post();
		assert.equal(created.status, 201, await created.clone().text());
		const id = created.headers.get('Location')!.split('/').pop()!;

		// PATCH: the body is spent, so no second call; tus-js-client retries on the 503
		lose = 1;
		const patched = await t.patch(id, 0);
		assert.equal(patched.status, 503);
		assert.equal(patched.headers.get('Retry-After'), '5');
		assert.equal(patched.headers.get('Tus-Resumable'), '1.0.0');
		assert.deepEqual(calls, ['PATCH']);

		// HEAD: asked again once, and the second try answers the offset
		calls.length = 0;
		lose = 1;
		const head = await t.head(id);
		assert.equal(head.status, 200);
		assert.equal(head.headers.get('Upload-Offset'), '0');
		assert.deepEqual(calls, ['HEAD', 'HEAD']);

		// HEAD lost twice: 423, the one status tus-js-client retries on HEAD without starting over
		calls.length = 0;
		lose = 2;
		assert.equal((await t.head(id)).status, 423);

		// The client's retry of the chunk lands
		assert.equal((await t.patch(id, 0)).status, 204);
	});

	it('upload → original kept → transcode queued, and Bunny never hears of it', async () => {
		const e = env();
		const t = await r2Upload(e);
		const created = await t.post();
		assert.equal(created.status, 201, await created.clone().text());
		const uploadId = created.headers.get('Location')!.split('/').pop()!;

		assert.equal((await t.patch(uploadId, 0)).status, 204);
		// A retried or skipped chunk: 409 with where the stored bytes end
		const skipped = await t.patch(uploadId, 2 * CHUNK);
		assert.equal(skipped.status, 409);
		assert.equal(skipped.headers.get('Upload-Offset'), String(CHUNK));
		const head = await t.head(uploadId);
		assert.equal(head.headers.get('Upload-Offset'), String(CHUNK));
		assert.equal((await t.patch(uploadId, CHUNK)).status, 204);
		assert.equal((await t.patch(uploadId, 2 * CHUNK)).status, 204);

		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)), 'the original is complete');
		const jobs = e.TRANSCODE_QUEUE.messages as TranscodeJobMessage[];
		assert.equal(jobs.length, 1, 'one transcode');
		assert.equal(jobs[0].videoId, ID);
		const record = e.videos.read(ID);
		assert.equal(record.r2.status, 'queued');
		assert.deepEqual(bunnyCalls.filter((c) => c.includes('bunnycdn')), [], 'no Bunny request');
		assert.equal(e.PROCESSING_CHECK_QUEUE.messages.length, 0, 'Bunny is not polled for it');

		// The finished bytes are the only copy: no more writes, no delete
		assert.equal((await t.patch(uploadId, 0)).status, 409);
		assert.equal((await t.del(uploadId)).status, 409);
		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)));
	});

	it('an upload that was given up goes on with its next piece, by itself', async () => {
		const e = env();
		const t = await r2Upload(e);
		const uploadId = (await t.post()).headers.get('Location')!.split('/').pop()!;
		await t.patch(uploadId, 0);
		await e.videos.put(ID, JSON.stringify({ ...e.videos.read(ID), uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', at: '2026-11-10T00:00:00.000Z' } }));
		assert.equal((await t.head(uploadId)).headers.get('Upload-Offset'), String(CHUNK), 'the stored bytes stay');
		assert.equal((await t.patch(uploadId, CHUNK)).status, 204);
		assert.deepEqual([e.videos.read(ID).uploadStatus, e.videos.read(ID).processingIssue], ['uploading', undefined]);
		assert.equal((await t.patch(uploadId, 2 * CHUNK)).status, 204);
		assert.equal(e.videos.read(ID).uploadStatus, 'processing');
	});

	it('one that failed for another reason, with another upload on the record, does not: 410, so the client opens it again', async () => {
		const e = env();
		const t = await r2Upload(e);
		const uploadId = (await t.post()).headers.get('Location')!.split('/').pop()!;
		await t.patch(uploadId, 0);
		await e.videos.put(ID, JSON.stringify({ ...e.videos.read(ID), uploadStatus: 'failed', tusUpload: { ...e.videos.read(ID).tusUpload, sessionId: 'another' } }));
		const refused = await t.patch(uploadId, CHUNK);
		assert.equal(refused.status, 410);
		assert.equal(((await refused.json()) as { code?: string }).code, 'upload_stopped');
		assert.equal(e.videos.read(ID).uploadStatus, 'failed');
	});

	it('measures the speed of a piece from the end of the request before it, never over the time the device was away', async (ctx) => {
		const e = env();
		Object.assign(e, { SEARCH_DB: new SqliteD1() });
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
		const t = await r2Upload(e);
		const id = (await t.post()).headers.get('Location')!.split('/').pop()!;
		const seen = async () => { const r = await readProgress(e as never, ID); return [r?.speed, r?.timed_bytes, r?.timed_ms]; };
		ctx.mock.timers.tick(4000);
		assert.equal((await t.patch(id, 0)).status, 204);
		assert.deepEqual(await seen(), [CHUNK / 4, CHUNK, 4000]);
		ctx.mock.timers.tick(3600_000);
		assert.equal((await t.head(id)).status, 200);
		ctx.mock.timers.tick(2000);
		assert.equal((await t.patch(id, CHUNK)).status, 204);
		assert.deepEqual(await seen(), [CHUNK / 2, 2 * CHUNK, 6000]);
	});

	it('writes down how far it came and with which app, keeps it when it is finished and forgets it when it is cancelled', async () => {
		for (const end of ['finished', 'cancelled'] as const) {
			const e = env();
			Object.assign(e, { SEARCH_DB: new SqliteD1() });
			const t = await r2Upload(e);
			const uploadId = (await t.post()).headers.get('Location')!.split('/').pop()!;
			const seen = async () => { const r = await readProgress(e as never, ID); return [r?.stored, r?.breaks, r?.stopped, r?.last_byte_at !== null]; };
			assert.deepEqual(await seen(), [0, 0, null, false], 'listed before its first piece');
			for (let i = 0; i < 2; i++) assert.equal((await t.head(uploadId)).status, 200);
			assert.deepEqual(await seen(), [0, 1, 'interrupted', false]);
			assert.equal((await t.request(`/api/videos/tus/${uploadId}`, {
				method: 'PATCH', body: new Uint8Array(100),
				headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0', 'Content-Length': '100', 'X-AUN-Client': 'aun-studio/2.3.4 (Android 16)' },
			})).status, 204);
			assert.deepEqual(await seen(), [100, 1, null, true]);
			const row = await readProgress(e as never, ID);
			assert.deepEqual([row?.file_size, row?.app, row?.app_version], [SIZE, 'aun-studio/android', '2.3.4']);
			if (end === 'cancelled') assert.equal((await t.del(uploadId)).status, 204);
			else assert.equal((await t.patch(uploadId, 100, SIZE - 100)).status, 204);
			const after = await readProgress(e as never, ID);
			if (end === 'cancelled') assert.equal(after, null);
			else assert.deepEqual([after?.stored, after?.breaks, after?.stopped, typeof after?.ended_at], [SIZE, 1, null, 'string']);
		}
	});

	it('a failed video that has every byte still answers 409: its bytes never change', async () => {
		const e = env();
		const t = await r2Upload(e);
		const uploadId = (await t.post()).headers.get('Location')!.split('/').pop()!;
		for (const offset of [0, CHUNK, 2 * CHUNK]) assert.equal((await t.patch(uploadId, offset)).status, 204);
		await e.videos.put(ID, JSON.stringify({ ...e.videos.read(ID), uploadStatus: 'failed' }));
		assert.equal((await t.patch(uploadId, 0)).status, 409);
		assert.equal((await t.del(uploadId)).status, 409);
	});

	it('follows the channel at the last chunk and on a delete', async () => {
		const e = env() as any;
		const t = await r2Upload(e);
		e.channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const uploadId = (await t.post()).headers.get('Location')!.split('/').pop()!;
		await t.patch(uploadId, 0);
		await t.patch(uploadId, CHUNK);
		const put = e.MEDIA_ORIGINALS.put.bind(e.MEDIA_ORIGINALS);
		e.MEDIA_ORIGINALS.put = async (...args: unknown[]) => {
			e.channels.store.set('ch', JSON.stringify({ id: 'ch', userId: 'bob' }));
			return put(...args);
		};
		assert.equal((await t.patch(uploadId, 2 * CHUNK)).status, 404, 'moved with the last chunk on its way');
		assert.equal(e.videos.read(ID).uploadStatus, 'uploading');
		assert.equal((await t.del(uploadId)).status, 404, 'nor is it theirs to delete any more');
		assert.ok([...e.MEDIA_ORIGINALS.store.keys()].some((k: string) => k.startsWith(`src/${ID}/`)));
	});

	it('refuses an upload without its size, larger than announced, or past its length', async () => {
		const e = env();
		const t = await r2Upload(e);
		assert.equal((await t.post(SIZE + 1)).status, 400, 'not the file announced at initiate');
		const created = await t.post();
		const uploadId = created.headers.get('Location')!.split('/').pop()!;
		assert.equal((await t.patch(uploadId, 0, SIZE + CHUNK)).status, 400);
	});

	it('a client giving up deletes its partial bytes; the reaper reads the offset from the bucket', async () => {
		const e = env();
		const t = await r2Upload(e);
		const created = await t.post();
		const uploadId = created.headers.get('Location')!.split('/').pop()!;
		await t.patch(uploadId, 0);
		const record = e.videos.read(ID);
		assert.equal(await fetchTusOffset(e as never, record), CHUNK);
		assert.equal(await r2UploadOffset(e as never, ID, record.tusUpload.sessionId), CHUNK);
		assert.equal((await t.del(uploadId)).status, 204);
		assert.equal(await r2UploadOffset(e as never, ID, record.tusUpload.sessionId), 0);
	});

	it('the transcode turns it ready and published on the Cloudflare stack, with its own frame', async () => {
		const e = env();
		const t = await r2Upload(e);
		const created = await t.post();
		const uploadId = created.headers.get('Location')!.split('/').pop()!;
		for (let at = 0; at < SIZE; at += CHUNK) await t.patch(uploadId, at);
		const job = (e.TRANSCODE_QUEUE.messages as TranscodeJobMessage[])[0];
		await applyJobEvent(e as never, undefined, { videoId: ID, jobId: job.jobId, type: 'started', at: '2026-11-14T10:00:00.000Z', attempt: 1 });
		await applyJobEvent(e as never, undefined, { videoId: ID, jobId: job.jobId, type: 'ready', at: '2026-11-14T10:01:00.000Z', attempt: 1, result: RESULT, containerSeconds: 30 } as never);
		const v = e.videos.read(ID);
		assert.equal(v.uploadStatus, 'ready');
		assert.ok(v.playableAt);
		assert.equal(v.duration, 42);
		assert.equal(v.width, 1280);
		assert.equal(v.height, 720);
		assert.equal(v.media.providers.r2.status, 'ready');
		assert.equal(v.thumbnailType, 'auto');
		assert.equal(v.thumbnailUrl, `https://${MEDIA_HOST}/${job.access}/${ID}/${job.rev}/thumb.jpg`.replace(`/priv/`, '/priv/-/'));
		assert.equal(v.playUrl, undefined, 'no Bunny playlist on the record');
	});

	it('a failed final transcode fails the R2-only video and flags it', async () => {
		const e = env();
		const t = await r2Upload(e);
		const created = await t.post();
		const uploadId = created.headers.get('Location')!.split('/').pop()!;
		for (let at = 0; at < SIZE; at += CHUNK) await t.patch(uploadId, at);
		const job = (e.TRANSCODE_QUEUE.messages as TranscodeJobMessage[])[0];
		await applyJobEvent(e as never, undefined, { videoId: ID, jobId: job.jobId, type: 'failed', at: '2026-11-14T10:01:00.000Z', attempt: 3, final: true, error: 'ffmpeg exited 1' } as never);
		const v = e.videos.read(ID);
		assert.equal(v.uploadStatus, 'failed');
		assert.equal(v.processingIssue?.kind, 'encode_failed');
	});

	it('a placeholder without a Bunny copy is reused on a retry without asking Bunny', async () => {
		const e = env();
		await e.videos.put(ID, JSON.stringify(videoFixture({ id: ID, userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', media: initialMedia(['r2'], { videoId: ID }) })));
		assert.deepEqual(await checkReusable(e as never, ID, { ownerId: 'alice', channelId: 'ch' }), { kind: 'reuse' });
		assert.deepEqual(bunnyCalls, []);
	});

	it('a Bunny upload of a new video signs its TUS requests with the GUID, not our id', async () => {
		const e = env();
		await e.videos.put(ID, JSON.stringify(videoFixture({ id: ID, userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: SIZE, media: initialMedia(['bunny'], { videoId: ID, bunnyGuid: GUID, bunnyLibraryId: 123 }) })));
		e.TUS_SESSIONS.data.set('tus:session:s1', JSON.stringify({ videoId: ID, userId: 'alice', channelId: 'ch', tusEndpoint: 'https://video.bunnycdn.com/tusupload', tusHeaders: {}, expiresAt: '2099-01-01T00:00:00.000Z' }));
		const headers: Record<string, string>[] = [];
		globalThis.fetch = (async (_url: string, init?: RequestInit) => {
			headers.push(init?.headers as Record<string, string>);
			return new Response(null, { status: 201, headers: { Location: '/tusupload/b1' } });
		}) as typeof fetch;
		const app = new Hono();
		app.use('*', async (c, next) => {
			c.set('userId' as never, 'alice' as never);
			c.set('auth' as never, { userId: 'alice' } as never);
			await next();
		});
		app.route('/api/videos/tus', createTusRouter());
		const res = await app.request('/api/videos/tus', { method: 'POST', headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(SIZE), 'Upload-Metadata': `tusSessionId ${btoa('s1')}` } }, e);
		assert.equal(res.status, 201, await res.clone().text());
		assert.equal(headers[0].VideoId, GUID);
		assert.equal(headers[0].LibraryId, '123');
	});
});

describe('our own TUS target: the gate knows where the bytes end, a listing only when it is needed', () => {
	/** Listings of the upload's parts (r2UploadOffset), not completeOriginal's listing of the whole video */
	const partLists = (e: ReturnType<typeof env>) => e.MEDIA_ORIGINALS.lists.filter((p) => p.split('/').filter(Boolean).length >= 3).length;
	const uploadOf = (created: Response) => created.headers.get('Location')!.split('/').pop()!;

	it('chunks one after another: no PATCH asks the bucket where the bytes end', async () => {
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const t = await r2Upload(e);
		const id = uploadOf(await t.post());
		for (const offset of [0, CHUNK, 2 * CHUNK]) assert.equal((await t.patch(id, offset)).status, 204);
		assert.equal(partLists(e), 0, 'no ListObjects per PATCH');
		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)), 'the original is complete');
	});

	it('a short last chunk neither', async () => {
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const t = await r2Upload(e);
		const size = 2 * CHUNK + 100;
		await e.videos.put(ID, JSON.stringify({ ...e.videos.read(ID), fileSize: size }));
		const id = uploadOf(await t.post(size));
		assert.equal((await t.patch(id, 0)).status, 204);
		assert.equal((await t.patch(id, CHUNK)).status, 204);
		assert.equal((await t.patch(id, 2 * CHUNK, 100)).status, 204);
		assert.equal(partLists(e), 0);
		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)));
	});

	it('a resume (HEAD) lists, and the next chunk goes on without one', async () => {
		const e = env();
		const gate = new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => gate } });
		const t = await r2Upload(e);
		const id = uploadOf(await t.post());
		await t.patch(id, 0);
		await t.patch(id, CHUNK);
		const head = await t.head(id);
		assert.equal(head.headers.get('Upload-Offset'), String(2 * CHUNK));
		const before = partLists(e);
		assert.equal((await t.patch(id, 2 * CHUNK)).status, 204);
		assert.equal(partLists(e), before);
	});

	it('a new gate (a deploy) lists once', async () => {
		const e = env();
		const gate = () => new TusUploadGate({ waitUntil() {} } as DurableObjectState, e);
		let now = gate();
		Object.assign(e, { TUS_UPLOAD_GATE: { idFromName: (id: string) => id, get: () => now } });
		const t = await r2Upload(e);
		const id = uploadOf(await t.post());
		await t.patch(id, 0);
		now = gate();
		assert.equal((await t.patch(id, CHUNK)).status, 204);
		assert.equal((await t.patch(id, 2 * CHUNK)).status, 204);
		assert.equal(partLists(e), 1);
	});

	it('a skipped offset lists and answers 409 with where the bytes end; nothing is stored past the gap', async () => {
		const e = env();
		const t = await r2Upload(e);
		const id = uploadOf(await t.post());
		await t.patch(id, 0);
		const skipped = await t.patch(id, 2 * CHUNK);
		assert.equal(skipped.status, 409);
		assert.equal(skipped.headers.get('Upload-Offset'), String(CHUNK));
		assert.equal([...e.MEDIA_ORIGINALS.store.keys()].filter((k) => k.startsWith(`src/${ID}/`)).length, 1);
	});

	it('a repeated PATCH after it landed answers 409 with the stored end and keeps the first bytes', async () => {
		const e = env();
		const t = await r2Upload(e);
		const id = uploadOf(await t.post());
		await t.patch(id, 0);
		await t.patch(id, CHUNK);
		const key = [...e.MEDIA_ORIGINALS.store.keys()].find((k) => k.startsWith(`src/${ID}/`) && k.endsWith(String(CHUNK).padStart(15, '0')))!;
		const kept = e.MEDIA_ORIGINALS.store.get(key)!.slice();
		for (const offset of [0, CHUNK]) {
			const again = await t.patch(id, offset);
			assert.equal(again.status, 409, `repeat at ${offset}`);
			assert.equal(again.headers.get('Upload-Offset'), String(2 * CHUNK));
		}
		assert.deepEqual(e.MEDIA_ORIGINALS.store.get(key), kept);
		assert.equal((await t.patch(id, 2 * CHUNK)).status, 204);
	});

	it('an upload begun before the deploy (small parts, then bigger ones) goes on: one listing where the size changes', async () => {
		const e = env();
		const t = await r2Upload(e);
		const size = 4 * CHUNK;
		await e.videos.put(ID, JSON.stringify({ ...e.videos.read(ID), fileSize: size }));
		const id = uploadOf(await t.post(size));
		// The old code listed before each part; the parts it left look the same
		await t.patch(id, 0);
		await t.patch(id, CHUNK);
		const lists = partLists(e);
		assert.equal((await t.patch(id, 2 * CHUNK, 2 * CHUNK)).status, 204, 'a bigger chunk after smaller ones');
		assert.equal(partLists(e), lists + 1);
		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)));
	});

	it('recommends 64 MiB chunks when our own target takes the bytes, Bunny\'s 5 MiB otherwise', async () => {
		const k = kv() as unknown as KVNamespace;
		const base = { libraryId: 1, bunnyKey: 'k', userId: 'alice', channelId: 'ch', videoId: ID };
		assert.equal((await issueTusSession(k, { ...base, toR2: true })).chunkSize, R2_TUS_CHUNK_BYTES);
		assert.equal(R2_TUS_CHUNK_BYTES, 64 * 1024 * 1024);
		assert.equal((await issueTusSession(k, base)).chunkSize, 5 * 1024 * 1024);
		assert.ok(R2_TUS_CHUNK_BYTES <= MAX_R2_PATCH_BYTES);
	});
});

describe('signing, thumbnails, originals', () => {
	it('a new video\'s Bunny URLs are signed only through its own GUID → id mapping', async () => {
		const body = JSON.stringify({ items: [
			{ id: ID, playUrl: `https://${BUNNY_HOST}/${GUID}/playlist.m3u8`, thumbnailUrl: `https://${BUNNY_HOST}/${GUID}/thumbnail.jpg` },
			// Another record claiming the same GUID gets nothing
			{ id: OTHER, playUrl: `https://${BUNNY_HOST}/${GUID}/playlist.m3u8` },
		] });
		const asked: string[][] = [];
		const resolve = async (guids: string[]) => (asked.push(guids), new Map([[GUID, ID]]));
		const out = JSON.parse(await signBunnyUrlsInText(body, BUNNY_HOST, 'token-key', 1_800_000_000, resolve));
		assert.deepEqual(asked, [[GUID]], 'one lookup for the whole answer');
		assert.match(out.items[0].playUrl, /bcdn_token=/);
		assert.match(out.items[0].thumbnailUrl, /\?token=/);
		assert.equal(out.items[1].playUrl, `https://${BUNNY_HOST}/${GUID}/playlist.m3u8`, 'not signed for another record');
		// Nor when the lookup fails
		assert.equal(await signBunnyUrlsInText(body, BUNNY_HOST, 'token-key', 1_800_000_000, () => Promise.reject(new Error('down'))), body);
		// Without the resolver (old behaviour) a GUID that is not the id stays unsigned
		assert.equal(await signBunnyUrlsInText(body, BUNNY_HOST, 'token-key', 1_800_000_000), body);
	});

	it('an object without an id gets no signed URL, whether the copy is unknown, has an empty owner or can\'t be looked up', async () => {
		const urls = { playUrl: `https://${BUNNY_HOST}/${GUID}/playlist.m3u8`, thumbnailUrl: `https://${BUNNY_HOST}/${GUID}/thumbnail.jpg`, thumbnailSizes: { hd: `https://${BUNNY_HOST}/${GUID}/thumbnail.jpg` } };
		const lookups = {
			unknown: async () => new Map<string, string>(),
			empty: async () => new Map([[GUID, '']]),
			failed: () => Promise.reject(new Error('down')),
		};
		for (const ids of [{ id: '' }, { videoId: '' }, { id: '', videoId: '' }, { id: '', videoId: OTHER }]) {
			const body = JSON.stringify({ items: [{ ...ids, ...urls }] });
			for (const [name, lookup] of Object.entries(lookups)) {
				assert.equal(await signBunnyUrlsInText(body, BUNNY_HOST, 'token-key', 1_800_000_000, lookup), body, `${JSON.stringify(ids)}, ${name}`);
			}
		}
	});

	it('a stored private R2 frame is signed per response for its own video only', async () => {
		const frame = `https://${MEDIA_HOST}/priv/-/${ID}/abcdefgh12345678/thumb.jpg`;
		const body = JSON.stringify({ videos: [{ id: ID, thumbnailUrl: frame }, { id: OTHER, thumbnailUrl: frame }] });
		const out = JSON.parse(await signMediaFramesInText(body, MEDIA_HOST, 'sign-key', 1_800_000_000));
		const expires = Math.ceil((1_800_000_000 + 6 * 3600) / 3600) * 3600;
		// A file token: the frame alone, never the playlist (apps/media/src/edge.ts)
		const token = await mediaFileToken('sign-key', ID, 'abcdefgh12345678', 'thumb.jpg', expires);
		assert.equal(out.videos[0].thumbnailUrl, `https://${MEDIA_HOST}/priv/${token}/${ID}/abcdefgh12345678/thumb.jpg`);
		assert.ok(!(await verifyMediaToken('sign-key', token, ID, 'abcdefgh12345678', 1_800_000_000)), 'not a folder token');
		assert.equal(out.videos[1].thumbnailUrl, frame, 'never for another video');
		assert.ok(isR2FrameOf(frame, ID, MEDIA_HOST));
		assert.ok(!isR2FrameOf(frame, OTHER, MEDIA_HOST));
	});

	it('custom thumbnails go where the settings store them; the purge removes R2 copies', async () => {
		const e = env();
		await saveMediaSettings(e as never, R2_ONLY, 'admin-1');
		const stored = await storeCustomThumbnail(e as never, ID, cleanPicture(jpeg())!);
		assert.equal(stored.store, 'r2');
		assert.ok(stored.thumbnailUrl.startsWith(`https://${MEDIA_HOST}/${r2ThumbnailPrefix(ID)}`));
		assert.ok(isR2ThumbnailOf(stored.thumbnailUrl, ID, MEDIA_HOST));
		assert.equal(stored.thumbnailSizes.hd, stored.thumbnailUrl);
		assert.equal([...e.MEDIA.store.keys()].filter((k) => k.startsWith(r2ThumbnailPrefix(ID))).length, 1);
		await purgeVideoMedia(e as never, ID);
		assert.equal([...e.MEDIA.store.keys()].filter((k) => k.startsWith(r2ThumbnailPrefix(ID))).length, 0);
	});

	it('retention never deletes the original of a video R2 alone holds', async () => {
		const e = env();
		const old = '2026-01-01T00:00:00.000Z';
		for (const [id, media] of [[ID, initialMedia(['r2'], { videoId: ID })], [OTHER, undefined]] as const) {
			await e.videos.put(id, JSON.stringify({ id, ...(media ? { media } : {}) }));
			await e.MEDIA_ORIGINALS.put(originalManifestKey(id), '{}');
			await e.SEARCH_DB.prepare('INSERT INTO media_originals (video_id, upload_id, bytes, parts, completed_at) VALUES (?1, ?2, 10, 1, ?3)').bind(id, 'u', old).run();
		}
		assert.deepEqual(await sweepOriginals(e as never, Date.parse('2026-11-14T00:00:00Z')), { deleted: 1 });
		assert.ok(e.MEDIA_ORIGINALS.store.has(originalManifestKey(ID)), 'the sole copy\'s master stays');
		assert.ok(!e.MEDIA_ORIGINALS.store.has(originalManifestKey(OTHER)), 'a legacy (Bunny) original past the ceiling goes');
		const row = await e.SEARCH_DB.prepare('SELECT keep FROM media_originals WHERE video_id = ?1').bind(ID).first<{ keep: string }>();
		assert.equal(row?.keep, 'sole_copy');
		// Marked: the next run does not read it again
		assert.deepEqual(await sweepOriginals(e as never, Date.parse('2026-11-15T00:00:00Z')), { deleted: 0 });
	});

	it('the transcode of a video that names R2 runs even when global ingest leaves R2 out', async () => {
		const e = env();
		await saveMediaSettings(e as never, { ...DEFAULT_MEDIA_SETTINGS, ingest: ['bunny'] }, 'admin-1');
		await e.videos.put(ID, JSON.stringify(videoFixture({ id: ID, uploadStatus: 'processing', media: initialMedia(['r2'], { videoId: ID }) })));
		assert.equal((await enqueueTranscode(e as never, ID, 'upload')).queued, true);
	});

	it('playlist locations only use Bunny CDN hosts or the configured hostname', () => {
		const settings = { bunny_hostname: BUNNY_HOST };
		assert.deepEqual(playlistLocation(settings, {
			id: ID, playUrl: `https://example.org/${ID}/playlist.m3u8`,
		}), { host: BUNNY_HOST, id: ID });
		assert.equal(playlistLocation({}, { id: ID, playUrl: `https://example.org/${ID}/playlist.m3u8` }), null);
	});

	it('the Short/format check reads Bunny under the GUID, and an R2-only video from its transcode', async () => {
		const bunnyVideo = { id: ID, playUrl: `https://${BUNNY_HOST}/${GUID}/playlist.m3u8`, media: initialMedia(['bunny'], { videoId: ID, bunnyGuid: GUID }) };
		assert.deepEqual(playlistLocation({ bunny_hostname: BUNNY_HOST }, bunnyVideo), { host: BUNNY_HOST, id: GUID });
		assert.deepEqual(playlistLocation({ bunny_hostname: BUNNY_HOST }, { id: OTHER }), { host: BUNNY_HOST, id: OTHER }, 'legacy: the id is the GUID');
		const r2Only = { id: ID, width: 720, height: 1280, duration: 30, media: initialMedia(['r2'], { videoId: ID }) };
		assert.equal(playlistLocation({ bunny_hostname: BUNNY_HOST }, r2Only), null);
		assert.deepEqual(await readEncodedSize(env() as never, r2Only), { width: 720, height: 1280, duration: 30, source: 'transcode' });
		assert.deepEqual(bunnyCalls, [], 'Bunny is not asked about a video it does not hold');
	});
});
