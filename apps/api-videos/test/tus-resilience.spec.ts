/**
 * The TUS proxy keeps uploads resumable through transient trouble.
 *
 * Production v2026.11.09.5: a KV failure mid-upload answered 500 on PATCH and
 * then on HEAD, and tus-js-client answers a non-423 error on HEAD by creating a
 * NEW upload, from byte 0. Now:
 * - HEAD answers from Bunny even when KV is down (the durable copy of the
 *   session on the video record), and any transient failure on HEAD is a 423
 *   (the one status tus-js-client retries on HEAD); only Bunny saying the
 *   upload is gone is a 404;
 * - PATCH/POST transient failures are 503 + Retry-After, never 500;
 * - sessions outlive long uploads and long bulk queues, survive a new Worker
 *   version (nothing session-critical in isolate memory), and POST signs with
 *   a fresh Bunny signature instead of the one stored at initiate;
 * - the final chunk is marked processed once, even when marking fails the
 *   first time;
 * - uploadResume re-authorises the SAME video and hands back its upload.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { discoveryVisibilityEpochs, recordDiscoveryWriter, isVideoPubliclyVisible, originalManifestKey, originalPartKey, withErrorReporting } from '@al-ummah/shared-types';
import { loggingMiddleware } from '../src/middleware/logging';
import { logger } from '../src/lib/logger';
import { readProgress } from '../src/lib/uploads/progress';
import { SqliteD1 } from './search-sqlite-d1';
import { TusUploadGate, createTusRouter, clearTusSessionCache } from '../src/endpoints/video/tus/tusProxy';
import { UploadCompleteEndpoint } from '../src/endpoints/video/uploadComplete';
import { UploadFailedEndpoint } from '../src/endpoints/video/uploadFailed';
import { UploadResumeEndpoint } from '../src/endpoints/video/uploadResume';
import { MessageType } from '../src/lib/queue';
import { markUploadComplete } from '../src/lib/uploads/lifecycle';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { ownHostsOfEnv } from '@al-ummah/tenancy';

const CHUNK = 1024;
const SIZE = 4 * CHUNK;
const realFetch = globalThis.fetch;

/** KV fake that can be switched to failing (a KV outage). */
function flakyKv() {
	const data = new Map<string, string>();
	const state = { failing: false };
	return {
		data,
		state,
		get: async (key: string) => {
			if (state.failing) throw new Error('KV GET failed: 503');
			return data.get(key) ?? null;
		},
		put: async (key: string, value: string) => {
			if (state.failing) throw new Error('KV PUT failed: 503');
			data.set(key, value);
		},
		delete: async (key: string) => void data.delete(key),
	};
}

/** Bunny stub; `next` overrides the answer to the next matching request. */
function bunnyStub() {
	const s = {
		offset: 0,
		uploads: 0,
		gone: false,
		/** Creates Bunny answers 201 for and then does not have (2026-12-14) */
		loseNext: 0,
		failNext: [] as Array<{ method: string; status?: number; network?: boolean }>,
		postHeaders: [] as Record<string, string>[],
	};
	globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const u = String(url);
		const method = init?.method ?? 'GET';
		const i = s.failNext.findIndex((f) => f.method === method);
		if (i >= 0) {
			const [f] = s.failNext.splice(i, 1);
			if (f.network) throw new TypeError('fetch failed');
			return new Response('upstream trouble', { status: f.status });
		}
		if (method === 'POST' && u === 'https://video.bunnycdn.com/tusupload') {
			s.uploads++;
			s.offset = 0;
			s.gone = s.loseNext > 0;
			if (s.gone) s.loseNext--;
			s.postHeaders.push(init?.headers as Record<string, string>);
			return new Response(null, { status: 201, headers: { Location: `/tusupload/b${s.uploads}` } });
		}
		if (/\/tusupload\/b\d+$/.test(u)) {
			if (s.gone) return new Response(null, { status: 404 });
			if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'Upload-Offset': String(s.offset), 'Upload-Length': String(SIZE) } });
			if (method === 'PATCH') {
				const at = Number((init?.headers as Record<string, string>)['Upload-Offset']);
				if (at !== s.offset) return new Response(null, { status: 409 });
				s.offset = at + CHUNK;
				return new Response(null, { status: 204, headers: { 'Upload-Offset': String(s.offset) } });
			}
		}
		throw new Error(`unexpected fetch ${method} ${u}`);
	}) as typeof fetch;
	return s;
}

it('refuses Bunny upload locations outside the upload service', async (t) => {
	const h = harness();
	let redirect: RequestRedirect | undefined;
	t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
		redirect = init?.redirect;
		return new Response(null, { status: 201, headers: { Location: 'https://example.org/tusupload/fixture' } });
	});
	const response = await h.post();
	assert.equal(response.status, 503);
	assert.equal(redirect, 'manual');
	assert.equal(response.headers.get('Location'), null);
	assert.equal([...h.kv.data.keys()].some((key) => key.startsWith('tus:upload:')), false);
});

it('rejects a TUS redirect before recording an upload even when its Location is on Bunny', async (t) => {
	const h = harness();
	t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(init?.redirect, 'manual');
		return new Response(null, { status: 307, headers: { Location: '/tusupload/fixture' } });
	});
	const response = await h.post();
	assert.equal(response.status, 503);
	assert.equal(response.headers.get('Location'), null);
	assert.equal([...h.kv.data.keys()].some((key) => key.startsWith('tus:upload:')), false);
});

function harness(user = 'alice', logRequests = false) {
	const kv = flakyKv();
	const videos = new MemoryBucket({ vid: videoFixture({ id: 'vid', userId: 'alice', channelId: 'ch', uploadStatus: 'uploading', fileSize: SIZE }) });
	const queue = new MemoryQueue();
	// The initiate session, with a Bunny signature that expired long ago
	kv.data.set('tus:session:s1', JSON.stringify({
		videoId: 'vid', userId: 'alice', channelId: 'ch', tusEndpoint: 'https://video.bunnycdn.com/tusupload',
		tusHeaders: { AuthorizationSignature: 'stale', AuthorizationExpire: '1', LibraryId: '123', VideoId: 'vid' },
		expiresAt: '2000-01-01T00:00:00.000Z',
	}));
	const app = new Hono();
	if (logRequests) app.use('*', loggingMiddleware);
	app.use('*', async (c, next) => {
		c.set('userId' as never, user as never);
		c.set('auth' as never, { userId: user } as never);
		await next();
	});
	app.route('/api/videos/tus', createTusRouter());
	const env = { TUS_SESSIONS: kv, videos, queue, 'bunny-stream-key': 'k', bunny_stream_library_id: '123' };
	const request = (path: string, init: RequestInit) => app.request(path, init, env);
	const post = async (sessionId = 's1') => request('/api/videos/tus', {
		method: 'POST',
		headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(SIZE), 'Upload-Metadata': `tusSessionId ${btoa(sessionId)}` },
	});
	const head = (id: string) => request(`/api/videos/tus/${id}`, { method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0' } });
	const patch = (id: string, offset: number) => request(`/api/videos/tus/${id}`, {
		method: 'PATCH',
		body: new Uint8Array(CHUNK),
		headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Tus-Resumable': '1.0.0' },
	});
	return { app, kv, videos, queue, env, request, post, head, patch };
}

async function created(h: ReturnType<typeof harness>): Promise<string> {
	const res = await h.post();
	assert.equal(res.status, 201, await res.clone().text());
	return res.headers.get('Location')!.split('/').pop()!;
}

const completions = (h: ReturnType<typeof harness>) =>
	h.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadCompleted).length;

describe('TUS proxy resilience', () => {
	let bunny: ReturnType<typeof bunnyStub>;
	beforeEach(() => {
		clearTusSessionCache();
		bunny = bunnyStub();
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	describe('Bunny answers 201 for an upload it does not have (2026-12-14)', () => {
		it('creates it again for the same video, so the file goes up', async () => {
			const h = harness();
			bunny.loseNext = 2;
			const id = await created(h);
			assert.equal(bunny.uploads, 3);
			const first = await h.patch(id, 0);
			assert.equal(first.status, 204, 'the first PATCH lands on an upload Bunny has');
			assert.equal(first.headers.get('Upload-Offset'), String(CHUNK));
			assert.match((h.videos.read('vid') as any).tusUpload.bunnyUploadUrl, /\/tusupload\/b3$/);
		});

		it('asks the client to retry when every create is lost, and records no upload', async () => {
			const h = harness();
			bunny.loseNext = 99;
			const res = await h.post();
			assert.equal(res.status, 503);
			assert.ok(res.headers.get('Retry-After'));
			assert.equal(res.headers.get('Location'), null);
			assert.equal(bunny.uploads, 3, 'a bounded number of creates');
			assert.equal((h.videos.read('vid') as any).tusUpload, undefined);
			assert.equal([...h.kv.data.keys()].some((key) => key.startsWith('tus:upload:')), false);
		});

		it('creates once when the upload is there, or when the check itself fails', async () => {
			await created(harness());
			assert.equal(bunny.uploads, 1);
			for (const failure of [{ method: 'HEAD', status: 503 }, { method: 'HEAD', network: true }]) {
				const before = bunny.uploads;
				bunny.failNext.push(failure);
				await created(harness());
				assert.equal(bunny.uploads, before + 1);
			}
		});
	});

	it('creates and resumes an R2 original above 5 GiB and completes through the upload queue', async (t) => {
		const h = harness();
		const partSize = 5 * 1024 ** 2;
		const offset = 3276 * partSize; // Over 15 GiB, and more than one list page.
		const size = offset + CHUNK;
		const originals = new Map<string, { key: string; size: number; uploaded: Date }>();
		let manifest: { size: number } | undefined;
		class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
			constructor(length: number) { super(); assert.equal(length, CHUNK); }
		}
		t.mock.method(globalThis, 'fetch', async () => { throw new Error('Bunny should not handle this upload'); });
		Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: TestFixedLengthStream });
		t.after(() => Reflect.deleteProperty(globalThis, 'FixedLengthStream'));
		await h.videos.put('vid', JSON.stringify({
			...h.videos.read('vid'), fileSize: size, media: { providers: { r2: { status: 'pending' } } },
		}));
		const env = {
			...h.env,
			MEDIA_ORIGINALS: {
				head: async (key: string) => originals.get(key) ?? null,
				list: async ({ prefix, limit, cursor }: R2ListOptions) => {
					const matches = [...originals.values()].filter(({ key }) => key.startsWith(prefix!));
					const next = Number(cursor ?? 0) + (limit ?? 1000);
					return { objects: matches.slice(Number(cursor ?? 0), next), truncated: next < matches.length, cursor: String(next) };
				},
				put: async (key: string, body: string | ReadableStream, options: R2PutOptions) => {
					if (key === originalManifestKey('vid')) {
						manifest = JSON.parse(body as string);
						return {};
					}
					assert.deepEqual(options.onlyIf, { etagDoesNotMatch: '*' });
					const bytes = (await new Response(body).arrayBuffer()).byteLength;
					assert.equal(bytes, CHUNK);
					originals.set(key, { key, size: bytes, uploaded: new Date() });
					return {};
				},
			},
		};
		const post = (length: string) => h.app.request('/api/videos/tus', {
			method: 'POST', headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': length, 'Upload-Metadata': `tusSessionId ${btoa('s1')}` },
		}, env);
		assert.equal((await post('9007199254740992')).status, 400);
		assert.equal((await post(String(size - 1))).status, 400);
		const created = await post(String(size));
		assert.equal(created.status, 201, await created.clone().text());
		const id = created.headers.get('Location')!.split('/').pop()!;
		const uploadKey = id.split('.')[0]!;
		for (let at = 0; at < offset; at += partSize) {
			const key = originalPartKey('vid', uploadKey, at);
			originals.set(key, { key, size: partSize, uploaded: new Date() });
		}

		clearTusSessionCache();
		const path = `/api/videos/tus/${id}`;
		const head = await h.app.request(path, {
			method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0' },
		}, env);
		assert.equal(head.status, 200);
		assert.equal(head.headers.get('Upload-Length'), String(size));
		assert.equal(head.headers.get('Upload-Offset'), String(offset));
		const patch = await h.app.request(path, {
			method: 'PATCH', body: new Uint8Array(CHUNK),
			headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset), 'Content-Length': String(CHUNK), 'Content-Type': 'application/offset+octet-stream' },
		}, env);
		assert.equal(patch.status, 204, await patch.clone().text());
		assert.equal(patch.headers.get('Upload-Offset'), String(size));
		assert.equal(manifest?.size, size);
		assert.equal(h.videos.read('vid').uploadStatus, 'processing');
		assert.equal(completions(h), 1);
	});

	for (const { name, failure, expected } of [
		{ name: 'failed R2 precondition', failure: null, expected: true },
		{ name: 'R2 10058', failure: 'put: Reduce your concurrent request rate for the same object. (10058)', expected: true },
		{ name: 'unexpected R2 failure', failure: 'R2 write unavailable', expected: false },
	]) {
		it(`responds to a PATCH with ${name} and reports only unexpected errors`, async (t) => {
			class TestFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
				constructor(_length: number) { super(); }
			}
			Object.defineProperty(globalThis, 'FixedLengthStream', { configurable: true, value: TestFixedLengthStream });
			t.after(() => Reflect.deleteProperty(globalThis, 'FixedLengthStream'));
			const warning = t.mock.method(logger, 'warn', (_message: string) => {});
			const summary = t.mock.method(logger, 'request', () => {});
			const ingestUrl = 'https://errors.example.test/internal/errors';
			const published: unknown[] = [];
			t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
				assert.equal(url, ingestUrl);
				published.push(...JSON.parse(init.body as string).events);
				return new Response(null, { status: 204 });
			});
			const h = harness('alice', true);
			h.kv.data.set('tus:upload:direct', JSON.stringify({ videoId: 'vid', userId: 'alice', target: 'r2', fileSize: SIZE }));
			const env = {
				...h.env,
				ERRORS_INGEST_URL: ingestUrl,
				INTERNAL_API_KEY: 'test-key',
				MEDIA_ORIGINALS: {
					list: async () => ({ objects: [], truncated: false }),
					put: async () => {
						if (failure) throw new Error(failure);
						return null;
					},
				},
			};
			const handle = withErrorReporting('api-videos', (req, bindings: typeof env) => h.app.fetch(req, bindings), ownHostsOfEnv);
			const path = '/api/videos/tus/direct.vid';
			const pending: Promise<unknown>[] = [];
			const res = await handle(new Request(`https://videos.example.test${path}`, {
				method: 'PATCH',
				body: new Uint8Array(CHUNK),
				headers: { 'Content-Type': 'application/offset+octet-stream', 'Content-Length': String(CHUNK), 'Upload-Offset': '0', 'Tus-Resumable': '1.0.0' },
			}), env, { waitUntil: (work) => { pending.push(work); } });
			await Promise.all(pending);
			assert.equal(res.status, 503, await res.clone().text());
			assert.equal(res.headers.get('Retry-After'), '5');
			assert.equal(res.headers.get('X-Error-Expected'), expected ? 'busy' : null);
			assert.equal(res.headers.has('X-Error-Ref'), !expected);
			assert.equal(warning.mock.callCount(), 1);
			assert.match(String(warning.mock.calls[0].arguments[0]), expected ? /Chunk write contended/ : /Could not store a chunk/);
			assert.equal(summary.mock.callCount(), expected ? 0 : 1);
			assert.equal(pending.length, expected ? 0 : 1);
			assert.equal(published.length, expected ? 0 : 1);
			if (!expected) assert.equal((published[0] as { status: number }).status, 503);
		});
	}

	it('POST signs with a fresh Bunny signature, not the expired one stored at initiate', async () => {
		const h = harness();
		await created(h);
		const sent = bunny.postHeaders[0];
		assert.notEqual(sent.AuthorizationSignature, 'stale');
		assert.ok(Number(sent.AuthorizationExpire) > Date.now() / 1000, 'signature expires in the future');
		assert.equal(sent.VideoId, 'vid');
	});

	it('a PATCH that finds no session answers a plain 404 and logs why, with the ray id (#1957)', async () => {
		const logged: Array<Record<string, unknown>> = [];
		const keep = { log: console.log, warn: console.warn, error: console.error };
		const capture = (...args: unknown[]) => {
			for (const a of args) if (a && typeof a === 'object' && String((a as { msg?: unknown }).msg).includes('PATCH found no session')) logged.push(a as Record<string, unknown>);
		};
		console.log = console.warn = console.error = capture as typeof console.log;
		try {
			const h = harness();
			const first = await created(h);
			// The KV entry has not reached this location and the isolate has no cache: only the video record is left
			clearTusSessionCache();
			h.kv.data.delete(`tus:upload:${first.split('.')[0]}`);
			assert.equal((await h.patch(first, 0)).status, 204, 'the record alone serves the upload');

			// A second create for the same video replaces the record's session: the first id is nowhere
			const second = await h.post();
			assert.equal(second.status, 201);
			clearTusSessionCache();
			h.kv.data.delete(`tus:upload:${second.headers.get('Location')!.split('/').pop()!.split('.')[0]}`);
			h.kv.data.delete(`tus:upload:${first.split('.')[0]}`);
			const lost = await h.request(`/api/videos/tus/${first}`, {
				method: 'PATCH',
				body: new Uint8Array(CHUNK),
				headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(CHUNK), 'Tus-Resumable': '1.0.0', 'cf-ray': '8f1a2b3c4d5e6f70-AMS' },
			});
			// The answer says nothing about which store held what: a caller not yet checked as the owner learns nothing
			assert.equal(lost.status, 404);
			assert.deepEqual(await lost.json(), { error: 'Upload not found' });
			assert.equal(lost.headers.get('X-Upload-Not-Found'), null);
			assert.equal(logged.length, 1);
			assert.equal(logged[0]!.why, 'session store: empty; video record: another session on the record');
			assert.equal(logged[0]!.ray, '8f1a2b3c4d5e6f70-AMS');

			// An id for a video with no record at all
			const unknown = await h.patch('00000000-0000-4000-8000-000000000000.nothere', 0);
			assert.equal(unknown.status, 404);
			assert.deepEqual(await unknown.json(), { error: 'Upload not found' });
			assert.equal(logged[1]!.why, 'session store: empty; video record: no video record');
			// HEAD answers 404 with no body and no reason header
			const headLost = await h.head(first);
			assert.equal(headLost.status, 404);
			assert.equal(headLost.headers.get('X-Upload-Not-Found'), null);
		} finally {
			Object.assign(console, keep);
		}
	});

	it('HEAD answers from Bunny while KV is down (durable copy on the video record)', async () => {
		const h = harness();
		const id = await created(h);
		assert.equal((await h.patch(id, 0)).status, 204);
		clearTusSessionCache(); // a new isolate / Worker version
		h.kv.state.failing = true;
		const res = await h.head(id);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('Upload-Offset'), String(CHUNK));
		assert.equal((await h.patch(id, CHUNK)).status, 204, 'PATCH too');
	});

	it('HEAD and PATCH still work after the KV entry is gone (expired)', async () => {
		const h = harness();
		const id = await created(h);
		h.kv.data.clear();
		clearTusSessionCache();
		assert.equal((await h.head(id)).status, 200);
		assert.equal((await h.patch(id, 0)).status, 204);
	});

	it('a new Worker version (empty isolate cache) resolves sessions from KV', async () => {
		const h = harness();
		const id = await created(h);
		clearTusSessionCache();
		assert.equal((await h.patch(id, 0)).status, 204);
	});

	it('HEAD: KV and the video record both unavailable -> 423 + Retry-After, never 500/404', async () => {
		const h = harness();
		const id = await created(h);
		clearTusSessionCache();
		h.kv.state.failing = true;
		h.videos.get = async () => { throw new Error('R2 unavailable'); };
		const res = await h.head(id);
		assert.equal(res.status, 423);
		assert.ok(Number(res.headers.get('Retry-After')) > 0);
	});

	it('KV entry gone and R2 failing -> retry (423/503), not "upload gone"', async () => {
		const h = harness();
		const id = await created(h);
		clearTusSessionCache();
		h.kv.data.clear();
		h.videos.get = async () => { throw new Error('R2 unavailable'); };
		assert.equal((await h.head(id)).status, 423);
		assert.equal((await h.patch(id, 0)).status, 503);
	});

	it('HEAD: Bunny 5xx, 429 or a network error -> 423 (client retries the same upload)', async () => {
		const h = harness();
		const id = await created(h);
		for (const fail of [{ status: 502 }, { status: 500 }, { status: 429 }, { network: true }]) {
			bunny.failNext.push({ method: 'HEAD', ...fail });
			const res = await h.head(id);
			assert.equal(res.status, 423, JSON.stringify(fail));
		}
		assert.equal((await h.head(id)).status, 200);
	});

	it('HEAD: an upstream success without an offset does not tell the client to rewind', async () => {
		const h = harness();
		const id = await created(h);
		assert.equal((await h.patch(id, 0)).status, 204);
		bunny.failNext.push({ method: 'HEAD', status: 200 });
		const uncertain = await h.head(id);
		assert.equal(uncertain.status, 423);
		assert.equal(uncertain.headers.get('Upload-Offset'), null);
		assert.equal((await h.head(id)).headers.get('Upload-Offset'), String(CHUNK));
	});

	it('HEAD: only Bunny saying the upload is gone answers 404', async () => {
		const h = harness();
		const id = await created(h);
		bunny.gone = true;
		assert.equal((await h.head(id)).status, 404);
	});

	it('PATCH: Bunny 5xx / network error / KV outage -> 503 + Retry-After; 409 stays 409', async () => {
		const h = harness();
		const id = await created(h);
		bunny.failNext.push({ method: 'PATCH', status: 500 });
		let res = await h.patch(id, 0);
		assert.equal(res.status, 503);
		assert.ok(Number(res.headers.get('Retry-After')) > 0);
		bunny.failNext.push({ method: 'PATCH', network: true }, { method: 'HEAD', network: true }, { method: 'HEAD', network: true });
		assert.equal((await h.patch(id, 0)).status, 503, 'Bunny stays away for every try');
		assert.equal((await h.patch(id, CHUNK * 2)).status, 409, 'offset mismatch is a 409 (client re-HEADs)');

		clearTusSessionCache();
		h.kv.state.failing = true;
		h.videos.get = async () => { throw new Error('R2 unavailable'); };
		res = await h.patch(id, 0);
		assert.equal(res.status, 503);
	});

	it('POST: KV outage or Bunny 5xx -> 503, unknown session -> 404', async () => {
		const h = harness();
		bunny.failNext.push({ method: 'POST', status: 503 });
		assert.equal((await h.post()).status, 503);
		h.kv.state.failing = true;
		assert.equal((await h.post()).status, 503);
		h.kv.state.failing = false;
		assert.equal((await h.post('nope')).status, 404);
	});

	it('advances the visibility shard when the upload gate finishes a legacy public video', async () => {
		const h = harness();
		const id = await created(h);
		const legacy = h.videos.read('vid');
		delete legacy.uploadStatus;
		legacy.isPublic = true;
		assert.ok(isVideoPubliclyVisible(legacy));
		await h.videos.put('vid', JSON.stringify(legacy));
		const settings = new MemoryBucket();
		for (const writer of ['api-videos', 'admin-api'] as const) {
			await recordDiscoveryWriter(settings, writer);
			settings.uploaded.set('discovery/visibility/v1/ready/' + writer, new Date(Date.now() - 120_001));
		}
		const epoch = async () => (await discoveryVisibilityEpochs(settings))('vid');
		const before = await epoch();
		assert.ok(before);
		const gate = new TusUploadGate({ waitUntil() {} } as never, { ...h.env, global_settings: settings });
		bunny.offset = SIZE - CHUNK;
		const res = await gate.fetch(new Request('https://gate/' + id, {
			method: 'PATCH', body: new Uint8Array(CHUNK),
			headers: { 'X-Tus-Gate-User': 'alice', 'Content-Type': 'application/offset+octet-stream',
				'Upload-Offset': String(bunny.offset), 'Tus-Resumable': '1.0.0' },
		}));
		assert.equal(res.status, 204);
		assert.equal(h.videos.read('vid').uploadStatus, 'processing');
		assert.ok(await epoch());
		assert.notEqual(await epoch(), before);
	});

	it('the final chunk is marked once even when marking fails the first time', async () => {
		const h = harness();
		const id = await created(h);
		for (let o = 0; o < SIZE - CHUNK; o += CHUNK) assert.equal((await h.patch(id, o)).status, 204);
		const realPut = h.videos.put.bind(h.videos);
		h.videos.put = async () => { throw new Error('R2 write failed'); };
		const last = await h.patch(id, SIZE - CHUNK);
		assert.equal(last.status, 204, 'Bunny took the bytes: the chunk succeeds');
		assert.equal(completions(h), 0);
		h.videos.put = realPut;
		assert.equal((await h.head(id)).status, 200);
		assert.equal(h.videos.read('vid').uploadStatus, 'processing', 'the next HEAD marks it');
		assert.equal(h.videos.read('vid').tusUpload, undefined, 'durable session cleared once uploaded');
		await h.head(id);
		bunny.failNext.push({ method: 'PATCH', status: 409 });
		assert.equal(completions(h), 1, 'processed once');
	});

	it('POST refuses a finished video (no content replacement with a long-lived session) and a deleted one', async () => {
		for (const uploadStatus of ['processing', 'ready']) {
			const h = harness();
			h.videos.store.set('vid', JSON.stringify(videoFixture({ id: 'vid', userId: 'alice', uploadStatus })));
			assert.equal((await h.post()).status, 409, uploadStatus);
		}
		const h = harness();
		h.videos.store.delete('vid');
		assert.equal((await h.post()).status, 404);
		assert.equal(bunny.uploads, 0, 'Bunny never asked');
	});

	it('follows the channel of now: one that moved, or a role taken away, ends the upload at every step', async () => {
		const h = harness();
		const { patch, head } = h;
		const channel = (value: unknown) => (h.env as any).channels.store.set('ch', JSON.stringify(value));
		(h.env as any).channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const SEARCH_DB = (h.env as any).SEARCH_DB = new SqliteD1();
		const stopped = async () => (await readProgress({ SEARCH_DB } as never, 'vid'))?.stopped;
		const id = await created(h);
		assert.equal((await patch(id, 0)).status, 204, 'the owner uploads');
		assert.equal(await stopped(), null);
		const closed = async (name: string) => {
			assert.equal((await head(id)).status, 404, `${name}: HEAD`);
			assert.equal((await patch(id, CHUNK)).status, 404, `${name}: PATCH`);
			assert.equal((await h.post()).status, 404, `${name}: POST`);
		};
		channel({ id: 'ch', userId: 'bob' });
		await closed('moved');
		channel({ id: 'ch', userId: 'bob', members: [{ userId: 'alice', role: 'moderator' }] });
		await closed('a role that may not upload');
		assert.equal(await stopped(), 'refused', 'the admin sees why');
		channel({ id: 'ch', userId: 'bob', members: [{ userId: 'alice', role: 'editor' }] });
		assert.equal((await head(id)).status, 200, 'a role that may');
		// Unreadable: retried, never "gone"
		const get = (h.env as any).channels.get;
		(h.env as any).channels.get = async () => { throw new Error('R2 down'); };
		assert.equal((await head(id)).status, 423);
		assert.equal((await patch(id, CHUNK)).status, 503);
		assert.equal((await h.post()).status, 503);
		(h.env as any).channels.get = get;
		assert.equal((await patch(id, CHUNK)).status, 204);
		// Moves with the last chunk on its way: stored by then, but the video never turns complete
		assert.equal((await patch(id, 2 * CHUNK)).status, 204);
		const bunny = globalThis.fetch;
		globalThis.fetch = (async (url: any, init: any) => {
			const res = await bunny(url, init);
			if (init?.method === 'PATCH') channel({ id: 'ch', userId: 'bob' });
			return res;
		}) as typeof fetch;
		assert.equal((await patch(id, 3 * CHUNK)).status, 404);
		globalThis.fetch = bunny;
		assert.equal(h.videos.read('vid').uploadStatus, 'uploading');
		assert.equal(h.queue.messages.length, 0, 'nothing is processed');
	});

	it('an admin\'s import needs no role on the channel, from before the mark too', async () => {
		const h = harness('admin');
		h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), uploadedBy: 'admin' }));
		(h.env as any).channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const session = JSON.parse(h.kv.data.get('tus:session:s1')!);
		h.kv.data.set('tus:session:s1', JSON.stringify({ ...session, userId: 'admin' }));
		assert.equal((await h.post()).status, 404, 'not an import');
		h.kv.data.set('tus:session:s1', JSON.stringify({ ...session, userId: 'admin', adminImport: true }));
		const id = await created(h);
		const head = () => h.head(id);
		assert.equal((await head()).status, 200);
		assert.equal(h.videos.read('vid').tusUpload.adminImport, true);
		// Its durable copy says so when KV is gone
		clearTusSessionCache();
		const kept = new Map(h.kv.data);
		h.kv.data.clear();
		assert.equal((await head()).status, 200);
		for (const [k, v] of kept) h.kv.data.set(k, v);
		// Another user's session is nobody else's import
		h.kv.data.set('tus:session:s1', JSON.stringify({ ...session, userId: 'other', adminImport: true }));
		const own = `tus:upload:${id.split('.')[0]}`;
		const { adminImport: _m, ...unmarked } = JSON.parse(h.kv.data.get(own)!);
		h.kv.data.set(own, JSON.stringify(unmarked));
		clearTusSessionCache();
		assert.equal((await head()).status, 404);
		h.kv.data.set('tus:session:s1', JSON.stringify({ ...session, userId: 'admin', adminImport: true }));
		// An upload created before the mark: its initiate session says so
		const key = `tus:upload:${id.split('.')[0]}`;
		const { adminImport: _mark, ...old } = JSON.parse(h.kv.data.get(key)!);
		h.kv.data.set(key, JSON.stringify(old));
		clearTusSessionCache();
		assert.equal((await head()).status, 200);
	});

	it('a removed or stopped upload is not brought back by late bytes', async () => {
		for (const gone of [{ isDeleted: true }, { abandoned: { at: 'x', reason: 'r', by: 'b', bunnyDeleted: true } }]) {
			const h = harness();
			(h.env as any).channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
			const id = await created(h);
			h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), ...gone }));
			assert.equal((await h.head(id)).status, 404);
			assert.equal(await markUploadComplete(h.env as never, { videoId: 'vid', userId: 'alice', fileSize: SIZE }), false);
			assert.equal(h.videos.read('vid').uploadStatus, 'uploading');
		}
	});

	it('a failure after the upload was stopped does not mark it again', async () => {
		const h = harness();
		const env = { ...h.env, channels: new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } }) } as any;
		const put = h.videos.put.bind(h.videos);
		(h.videos as any).put = async () => {
			(h.videos as any).put = put;
			h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), abandoned: { at: 'x' } }));
			throw new Error('R2 down');
		};
		const res = await buildApp((r: any) => r.post('/api/videos/upload/complete', UploadCompleteEndpoint), { userId: 'alice' }).request('/api/videos/upload/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: 'vid', fileSize: SIZE }) }, env);
		assert.ok(res.status >= 500);
		assert.equal(h.videos.read('vid').uploadStatus, 'uploading');
	});

	it('a session is not written onto an upload that is stopped while it is created', async () => {
		const h = harness();
		(h.env as any).channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const bunnyFetch = globalThis.fetch;
		globalThis.fetch = (async (url: any, init: any) => {
			const res = await bunnyFetch(url, init);
			h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), abandoned: { at: 'x' } }));
			return res;
		}) as typeof fetch;
		await h.post();
		globalThis.fetch = bunnyFetch;
		assert.equal(h.videos.read('vid').tusUpload, undefined);
	});

	it('no upload step brings a stopped or removed upload back, also when it is stopped meanwhile', async () => {
		const abandoned = { at: 'x', reason: 'r', by: 'channel-move:j', bunnyDeleted: true };
		const routes = (r: any) => {
			r.post('/api/videos/upload/complete', UploadCompleteEndpoint);
			r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint);
			r.post('/api/videos/upload/failed/:videoId', UploadFailedEndpoint);
		};
		const steps: Array<[string, string, unknown]> = [['POST', '/api/videos/upload/complete', { videoId: 'vid', fileSize: SIZE }], ['GET', '/api/videos/upload/resume/vid', undefined], ['POST', '/api/videos/upload/failed/vid', {}]];
		for (const [method, path, body] of steps) {
			for (const gone of [{ abandoned }, { isDeleted: true }]) {
				for (const when of ['before', 'meanwhile'] as const) {
					const h = harness();
					const env = { ...h.env, channels: new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } }) } as any;
					const stop = () => h.videos.store.set('vid', JSON.stringify({ ...JSON.parse(h.videos.store.get('vid')!), ...gone }));
					if (when === 'before') stop();
					else {
						// Between the first read and the conditional write
						const get = env.channels.get.bind(env.channels);
						env.channels.get = async (key: string) => {
							stop();
							return get(key);
						};
					}
					const res = await buildApp(routes, { userId: 'alice' }).request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
					const name = `${method} ${path} ${JSON.stringify(gone).slice(0, 14)} ${when}`;
					assert.equal(res.status, 404, name);
					if (method === 'GET') assert.ok(![...h.kv.data.keys()].some((k) => k.startsWith('tus:session:') && k !== 'tus:session:s1'), `${name}: no session is left`);
					const stored = h.videos.read('vid');
					assert.deepEqual([stored.uploadStatus, stored.processingIssue, stored.lastResumeAt], ['uploading', undefined, undefined], name);
					assert.equal(h.queue.messages.length, 0, name);
				}
			}
			// A channel that cannot be read: try again
			const h = harness();
			const env = { ...h.env, channels: { get: async () => Promise.reject(new Error('R2 down')) } } as any;
			const res = await buildApp(routes, { userId: 'alice' }).request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }, env);
			assert.deepEqual([res.status, !!res.headers.get('Retry-After')], [503, true], path);
			assert.equal(h.videos.read('vid').uploadStatus, 'uploading');
		}
	});

	it('stopped and moved to another owner while it completes: gone, not forbidden', async () => {
		const h = harness();
		const channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const get = channels.get.bind(channels);
		(channels as any).get = async (key: string) => {
			const channel = await get(key);
			h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), userId: 'next', abandoned: { at: 'x' } }));
			return channel;
		};
		const app = buildApp((r: any) => r.post('/api/videos/upload/complete', UploadCompleteEndpoint), { userId: 'alice' });
		const res = await app.request('/api/videos/upload/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: 'vid', fileSize: SIZE }) }, { ...h.env, channels } as any);
		assert.equal(res.status, 404);
	});

	it('refused as too long while it completes (#2436 N2): 413 video_too_long, the refusal kept, nothing announced', async () => {
		const h = harness();
		const issue = { kind: 'encode_failed', reason: 'too long', at: '2026-12-08T10:00:00.000Z', code: 'too_long' };
		const channels = new MemoryBucket({ ch: { id: 'ch', userId: 'alice' } });
		const get = channels.get.bind(channels);
		(channels as any).get = async (key: string) => {
			const channel = await get(key);
			// The refusal lands after the endpoint read the video, before its write
			h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), uploadStatus: 'failed', processingIssue: issue, processingAnnounced: 'failed' }));
			return channel;
		};
		const env = { ...h.env, channels } as any;
		const app = buildApp((r: any) => r.post('/api/videos/upload/complete', UploadCompleteEndpoint), { userId: 'alice' });
		const res = await app.request('/api/videos/upload/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ videoId: 'vid', fileSize: SIZE }) }, env);
		assert.equal(res.status, 413, await res.clone().text());
		const body = (await res.json()) as any;
		assert.deepEqual([body.code, body.problem], ['upload_too_large', 'video_too_long']);
		const v = h.videos.read('vid');
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.processingAnnounced], ['failed', issue, 'failed']);
		assert.equal((env.queue?.messages ?? []).filter((m: any) => m.type === MessageType.VideoUploadCompleted).length, 0);
	});

	it('a stopped upload is not found, whoever reports it failed', async () => {
		const h = harness();
		h.videos.store.set('vid', JSON.stringify({ ...h.videos.read('vid'), abandoned: { at: 'x' } }));
		const env = { ...h.env, channels: { get: async () => Promise.reject(new Error('R2 down')) } } as any;
		const app = buildApp((r: any) => r.post('/api/videos/upload/failed/:videoId', UploadFailedEndpoint), { userId: 'nobody' });
		assert.equal((await app.request('/api/videos/upload/failed/vid', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, env)).status, 404);
	});

	it('an upload id of another video or another user is refused', async () => {
		const h = harness();
		const id = await created(h);
		const [key] = id.split('.');
		assert.equal((await h.head(`${key}.other`)).status, 404);
		const mallory = harness('mallory');
		mallory.kv.data.set(`tus:upload:${key}`, h.kv.data.get(`tus:upload:${key}`)!);
		assert.equal((await mallory.head(id)).status, 403);
		assert.equal((await mallory.patch(id, 0)).status, 403);
	});
});

describe('TUS proxy holds every upload to its announced length (#1429)', () => {
	let bunny: ReturnType<typeof bunnyStub>;
	beforeEach(() => {
		clearTusSessionCache();
		bunny = bunnyStub();
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	const create = (h: ReturnType<typeof harness>, headers: Record<string, string>) =>
		h.request('/api/videos/tus', { method: 'POST', headers: { 'Tus-Resumable': '1.0.0', 'Upload-Metadata': `tusSessionId ${btoa('s1')}`, ...headers } });

	it('Upload-Defer-Length is refused and Upload-Length is required, before Bunny is asked', async () => {
		const h = harness();
		const deferred = await create(h, { 'Upload-Defer-Length': '1' });
		assert.equal(deferred.status, 400);
		assert.match(await deferred.text(), /Upload-Defer-Length is not supported/);
		const none = await create(h, {});
		assert.equal(none.status, 400);
		assert.match(await none.text(), /Upload-Length is required/);
		assert.equal(bunny.uploads, 0);
		assert.equal([...h.kv.data.keys()].some((key) => key.startsWith('tus:upload:')), false);
	});

	it('Upload-Defer-Length is refused even beside an Upload-Length; Bunny gets the announced length only', async () => {
		const h = harness();
		for (const value of ['1', '0', 'yes']) {
			const res = await create(h, { 'Upload-Length': String(SIZE), 'Upload-Defer-Length': value });
			assert.equal(res.status, 400, value);
			assert.match(await res.text(), /Upload-Defer-Length is not supported/);
		}
		assert.equal(bunny.uploads, 0);
		const res = await create(h, { 'Upload-Length': String(SIZE) });
		assert.equal(res.status, 201, await res.clone().text());
		assert.equal(bunny.postHeaders[0]['Upload-Length'], String(SIZE));
		assert.equal('Upload-Defer-Length' in bunny.postHeaders[0], false);
	});

	it('a chunked PATCH (no Content-Length) that runs past the length answers 413, not a retryable 503', async () => {
		const h = harness();
		const id = await created(h);
		// Bunny reads the body as it comes, like the real upload service: the cap fails the stream mid-copy
		const stub = globalThis.fetch;
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
			if (init?.method === 'PATCH' && init.body) await new Response(init.body as BodyInit).arrayBuffer();
			return stub(url, init);
		}) as typeof fetch;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(SIZE));
				controller.enqueue(new Uint8Array(1));
				controller.close();
			},
		});
		const res = await h.app.request(new Request(`http://x/api/videos/tus/${id}`, {
			method: 'PATCH',
			body: stream,
			duplex: 'half',
			headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': '0', 'Tus-Resumable': '1.0.0' },
		} as RequestInit), undefined, h.env);
		assert.equal(res.status, 413, await res.clone().text());
		assert.equal(((await res.json()) as { code: string }).code, 'payload_too_large');
		assert.equal(bunny.offset, 0, 'Bunny took nothing');
	});

	it('a video refused as longer than the plan allows takes no more bytes: create and PATCH are closed (410)', async () => {
		const h = harness();
		const id = await created(h);
		await h.videos.put('vid', JSON.stringify({ ...h.videos.read('vid'), uploadStatus: 'failed', processingIssue: { kind: 'encode_failed', reason: 'too long', at: '2026-12-08T10:00:00.000Z', code: 'too_long' } }));
		clearTusSessionCache();
		assert.equal((await h.patch(id, 0)).status, 410);
		assert.equal((await h.post()).status, 410);
		assert.equal(bunny.offset, 0);
		assert.equal(bunny.uploads, 1, 'no new Bunny upload');
	});

	it('a length other than the file the plan checked at initiate is refused on Bunny too', async () => {
		const h = harness();
		for (const length of [SIZE + 1, SIZE * 1000, SIZE - 1]) {
			const res = await create(h, { 'Upload-Length': String(length) });
			assert.equal(res.status, 400, String(length));
			assert.match(await res.text(), /does not match the file started at initiate/);
		}
		assert.equal(bunny.uploads, 0, 'Bunny never asked to take a bigger file');
	});

	it('a length other than the file the plan checked at initiate is refused on R2', async (t) => {
		const h = harness();
		t.mock.method(globalThis, 'fetch', async () => { throw new Error('Bunny should not handle this upload'); });
		await h.videos.put('vid', JSON.stringify({ ...h.videos.read('vid'), media: { providers: { r2: { status: 'pending' } } } }));
		const res = await create(h, { 'Upload-Length': String(SIZE * 2) });
		assert.equal(res.status, 400);
		assert.equal((await create(h, { 'Upload-Defer-Length': '1' })).status, 400);
	});

	it('a PATCH that would run past the announced length is refused before anything reaches Bunny', async () => {
		const h = harness();
		const id = await created(h);
		const patch = (offset: number, length: number) => h.request(`/api/videos/tus/${id}`, {
			method: 'PATCH',
			body: new Uint8Array(length),
			headers: { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(length), 'Tus-Resumable': '1.0.0' },
		});
		const over = await patch(SIZE - CHUNK / 2, CHUNK);
		assert.equal(over.status, 413);
		const body = await over.json() as { code: string; success: boolean };
		assert.equal(body.code, 'payload_too_large');
		assert.equal(body.success, false);
		assert.equal((await patch(SIZE + CHUNK, CHUNK)).status, 413, 'an offset past the end');
		assert.equal((await patch(0, SIZE + 1)).status, 413, 'one chunk bigger than the file');
		assert.equal(bunny.offset, 0, 'Bunny took nothing');
		assert.equal((await patch(0, CHUNK)).status, 204, 'a chunk inside the length still goes through');
	});

});

describe('uploadResume re-authorises the same video', () => {
	let bunny: ReturnType<typeof bunnyStub>;
	beforeEach(() => {
		clearTusSessionCache();
		bunny = bunnyStub();
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	function resumeApp(env: Record<string, unknown>, userId = 'alice') {
		const app = buildApp((r) => r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint), { userId });
		return (videoId = 'vid') => app.request(`/api/videos/upload/resume/${videoId}`, {}, env);
	}

	it('returns a new proxy session and the earlier upload id; the upload resumes at Bunny\'s offset', async () => {
		const h = harness();
		const id = await created(h);
		assert.equal((await h.patch(id, 0)).status, 204);
		const res = await resumeApp(h.env)();
		const body = await res.json() as any;
		assert.equal(res.status, 200, JSON.stringify(body));
		assert.equal(body.result.videoId, 'vid');
		assert.equal(body.result.tusUploadId, id, 'the same Bunny upload');
		assert.equal(body.result.minChunkSize, 65_536);
		assert.equal(body.result.tusUploadFileSize, SIZE, 'a different file must not resume it');
		assert.ok(h.kv.data.has(`tus:session:${body.result.tusSessionId}`));
		assert.equal(body.result.tusHeaders, undefined, 'no Bunny credentials to the client');
		const offset = await h.head(body.result.tusUploadId);
		assert.equal(offset.headers.get('Upload-Offset'), String(CHUNK));
		// When Bunny lost the bytes, the new session creates a new upload of the same video
		const again = await h.post(body.result.tusSessionId);
		assert.equal(again.status, 201);
		assert.match(again.headers.get('Location')!, /\.vid$/);
		assert.equal(bunny.uploads, 2);
	});

	it('names the file the earlier upload was created for, so another file of the same size is not sent into it', async () => {
		const h = harness();
		const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
		const upload = async (metadata: string) => {
			const res = await h.request('/api/videos/tus', { method: 'POST', headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(SIZE), 'Upload-Metadata': `tusSessionId ${btoa('s1')},${metadata}` } });
			assert.equal(res.status, 201);
			return ((await (await resumeApp(h.env)()).json()) as any).result;
		};
		const named = await upload(`filename ${b64('درس ١.mp4')},filehash ${b64('a'.repeat(64))}`);
		assert.equal(named.tusUploadFileName, 'درس ١.mp4');
		assert.equal(named.tusUploadFileHash, 'a'.repeat(64));
		const odd = await upload(`filename ${b64('x'.repeat(513))},filehash ${b64('not a hash')}`);
		assert.ok(odd.tusUploadId);
		assert.equal(odd.tusUploadFileName, undefined);
		assert.equal(odd.tusUploadFileHash, undefined);
	});

	it('any unfinished upload resumes (initiated, uploading, failed); a finished one says completed', async () => {
		for (const uploadStatus of ['initiated', 'uploading', 'failed']) {
			const h = harness();
			h.videos.store.set('vid', JSON.stringify(videoFixture({ id: 'vid', userId: 'alice', uploadStatus })));
			assert.equal((await resumeApp(h.env)()).status, 200, uploadStatus);
		}
		for (const uploadStatus of ['processing', 'ready']) {
			const h = harness();
			h.videos.store.set('vid', JSON.stringify(videoFixture({ id: 'vid', userId: 'alice', uploadStatus })));
			const res = await resumeApp(h.env)();
			assert.equal(res.status, 409);
			assert.equal(((await res.json()) as any).completed, true);
		}
	});

	it('another user\'s video is refused; a missing video is 404; KV down is 503', async () => {
		const h = harness();
		assert.equal((await resumeApp(h.env, 'mallory')()).status, 403);
		assert.equal((await resumeApp(h.env)('nope')).status, 404);
		h.kv.state.failing = true;
		const res = await resumeApp(h.env)();
		assert.equal(res.status, 503);
	});
});
