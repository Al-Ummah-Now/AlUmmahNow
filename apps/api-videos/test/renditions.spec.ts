/**
 * D11: renditions pre-encoded in desktop Studio. Staged in MEDIA_PRIVATE, handed to the first
 * transcode as `prebuilt`, verified there (apps/media), and cleaned up whatever happens.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PREBUILT_LIMITS, prebuiltPartKey, prebuiltParts, prebuiltStagingPrefix, type TranscodeJobMessage, type TranscodeResult } from '@al-ummah/shared-types';
import { RenditionFilePut, RenditionsCancel, RenditionsComplete, RenditionsCreate } from '../src/endpoints/video/renditions';
import { checkPlan, manifestKey, stagedSizes, sweepStaging } from '../src/lib/media/prebuilt';
import { readAtMost, storeExactly } from '../src/lib/media/prebuiltUploads';
import { applyJobEvent, clearDeliverySettingsCache, enqueueTranscode, withPrebuiltOutcome } from '../src/lib/media/r2-delivery';
import { Hono } from 'hono';
import { DEFAULT_MEDIA_SETTINGS } from '@al-ummah/shared-types';
import adminInternalRouter from '../src/routers/admin.router';
import { clearMediaSettingsCache, SETTINGS_KEY } from '../src/lib/media/settings';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';

const ID = '912859ed-e618-4d04-8438-874a74a251dd';

/** MEDIA_PRIVATE fake: any body, sizes in listings like R2. */
class StagingBucket {
	store = new Map<string, { body: unknown; size: number; uploaded: Date }>();
	async get(key: string) {
		const v = this.store.get(key);
		return v ? { key, size: v.size, body: v.body, json: async () => JSON.parse(String(v.body)) } : null;
	}
	async put(key: string, value: unknown) {
		const size = typeof value === 'string' ? value.length : (value as ArrayBuffer).byteLength;
		this.store.set(key, { body: value, size, uploaded: new Date() });
		return { key };
	}
	async delete(keys: string | string[]) {
		for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
	}
	async list(opts: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const keys = [...this.store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).sort().filter((k) => !opts.cursor || k > opts.cursor);
		const limit = opts.limit ?? 1000;
		const page = keys.slice(0, limit);
		return { objects: page.map((key) => ({ key, size: this.store.get(key)!.size, uploaded: this.store.get(key)!.uploaded })), truncated: keys.length > limit, cursor: keys.length > limit ? page[page.length - 1] : undefined };
	}
}

function env(video: Record<string, unknown> = {}) {
	clearDeliverySettingsCache();
	return {
		videos: new MemoryBucket({ [ID]: videoFixture({ id: ID, uploadStatus: 'uploading', ...video }) }),
		global_settings: new MemoryBucket(),
		MEDIA: new StagingBucket(),
		MEDIA_PRIVATE: new StagingBucket(),
		TRANSCODE_QUEUE: new MemoryQueue(),
		PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		MEDIA_SIGN_KEY: 'k',
		MEDIA_PUBLIC_HOST: 'media.qa.alummahnow.net',
	};
}

const app = (userId = 'owner') =>
	buildApp((r) => {
		r.post('/api/videos/:videoId/renditions', RenditionsCreate);
		r.put('/api/videos/:videoId/renditions/:stagingId/files/:rung/:file', RenditionFilePut);
		r.post('/api/videos/:videoId/renditions/:stagingId/complete', RenditionsComplete);
		r.delete('/api/videos/:videoId/renditions/:stagingId', RenditionsCancel);
	}, { userId });
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const FILES = [
	{ path: '360p/index.m3u8', bytes: 4 },
	{ path: '360p/init.mp4', bytes: 3 },
	{ path: '360p/seg_00001.m4s', bytes: 5 },
];
const PLAN = { rungs: ['360p'], files: FILES, encoder: 'Media Foundation (NVENC)' };

async function stage(e: ReturnType<typeof env>, user = 'owner') {
	const res = await app(user).request(`/api/videos/${ID}/renditions`, json(PLAN), e as never);
	return { res, body: (await res.json()) as any };
}
const put = (e: ReturnType<typeof env>, id: string, path: string, bytes: number) =>
	app().request(`/api/videos/${ID}/renditions/${id}/files/${path}`, { method: 'PUT', body: new Uint8Array(bytes) }, e as never);

describe('staging pre-encoded renditions', () => {
	beforeEach(() => clearDeliverySettingsCache());

	it('stages, takes each declared file at its size, completes, and the first transcode carries it', async () => {
		const e = env();
		const { res, body } = await stage(e);
		assert.equal(res.status, 201);
		const id = body.data.stagingId;
		assert.match(id, /^[a-f0-9]{16}$/);
		assert.deepEqual({ ...body.data, stagingId: 'x', createdAt: 'x' }, { stagingId: 'x', status: 'uploading', rungs: ['360p'], files: 3, bytes: 12, createdAt: 'x', encoder: 'Media Foundation (NVENC)', maxFileBytes: PREBUILT_LIMITS.maxFileBytes, partBytes: PREBUILT_LIMITS.partBytes });
		assert.ok(e.MEDIA_PRIVATE.store.has(manifestKey(ID, id)));

		// Not yet complete
		const early = await app().request(`/api/videos/${ID}/renditions/${id}/complete`, { method: 'POST' }, e as never);
		assert.equal(early.status, 409);
		assert.deepEqual(((await early.json()) as any).missing, FILES.map((f) => f.path));

		assert.equal((await put(e, id, '360p/index.m3u8', 3)).status, 400); // wrong size
		assert.equal((await put(e, id, '360p/other.m4s', 3)).status, 400); // not declared
		for (const f of FILES) assert.equal((await put(e, id, f.path, f.bytes)).status, 204);
		assert.ok(e.MEDIA_PRIVATE.store.has(`${prebuiltStagingPrefix(ID, id)}360p/seg_00001.m4s`));

		const done = await app().request(`/api/videos/${ID}/renditions/${id}/complete`, { method: 'POST' }, e as never);
		assert.equal(done.status, 200);
		assert.equal(e.videos.read(ID).prebuilt.status, 'ready');
		assert.equal((await put(e, id, '360p/init.mp4', 3)).status, 409);

		assert.equal((await enqueueTranscode(e as never, ID, 'upload')).queued, true);
		const job = e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		assert.deepEqual(job.prebuilt, { stagingId: id, rungs: ['360p'] });
		assert.equal(e.videos.read(ID).prebuilt.status, 'queued');

		// Too late for another one now
		assert.equal((await stage(e)).res.status, 409);

		// The job ends: the video forgets the staging; the outcome is on the result
		const result: TranscodeResult = {
			rungs: [{ name: '360p', width: 640, height: 360, maxrate: 800000, bytes: 10, segments: 1 }],
			objects: 4,
			bytes: 10,
			durationSeconds: 6,
			source: { width: 640, height: 360, durationSeconds: 6, bytes: 100, hasAudio: true },
			timings: { downloadMs: 1, transcodeMs: 0, uploadMs: 1, totalMs: 2 },
			thumbnail: 'thumb.jpg',
			prebuilt: { used: true },
		};
		await applyJobEvent(e as never, undefined, { videoId: ID, jobId: job.jobId, type: 'ready', at: new Date().toISOString(), attempt: 1, result });
		const after = e.videos.read(ID);
		assert.equal(after.prebuilt, undefined);
		assert.deepEqual(after.r2.result.prebuilt, { used: true });
	});

	it('a retry or admin re-transcode never carries staged renditions', async () => {
		const e = env({ prebuilt: { stagingId: '0123456789abcdef', status: 'ready', rungs: ['360p'], files: 3, bytes: 12, createdAt: new Date().toISOString() } });
		await enqueueTranscode(e as never, ID, 'retry');
		assert.equal((e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage)?.prebuilt, undefined);
	});

	it('a Studio replacement (an edited or restored source) never carries staged renditions', async () => {
		const e = env({ prebuilt: { stagingId: '0123456789abcdef', status: 'ready', rungs: ['360p'], files: 3, bytes: 12, createdAt: new Date().toISOString() } });
		await enqueueTranscode(e as never, ID, 'upload', { studioPublish: 'original' });
		const msg = e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage;
		assert.equal(msg?.studioSource, 'original');
		assert.equal(msg?.prebuilt, undefined);
	});

	it('an unfinished or stale staging is not handed over', async () => {
		for (const prebuilt of [
			{ stagingId: '0123456789abcdef', status: 'uploading', rungs: ['360p'], files: 3, bytes: 12, createdAt: new Date().toISOString() },
			{ stagingId: '0123456789abcdef', status: 'ready', rungs: ['360p'], files: 3, bytes: 12, createdAt: new Date(Date.now() - PREBUILT_LIMITS.staleAfterMs - 1000).toISOString() },
		]) {
			const e = env({ prebuilt });
			await enqueueTranscode(e as never, ID, 'upload');
			assert.equal((e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage)?.prebuilt, undefined);
		}
	});

	it('only the owner or an uploader; never once the server transcode started', async () => {
		assert.equal((await stage(env(), 'stranger')).res.status, 403);
		assert.equal((await stage(env({ r2: { status: 'transcoding', jobId: 'j', rev: 'abcdefgh12345678', access: 'priv', attempts: 1, queuedAt: 'x' } }))).res.status, 409);
	});

	it('a new staging replaces an unfinished one; cancel deletes the files', async () => {
		const e = env();
		const first = (await stage(e)).body.data.stagingId;
		await put(e, first, '360p/init.mp4', 3);
		const second = (await stage(e)).body.data.stagingId;
		assert.notEqual(first, second);
		assert.equal([...e.MEDIA_PRIVATE.store.keys()].some((k) => k.includes(first)), false);
		assert.equal((await put(e, first, '360p/init.mp4', 3)).status, 404);
		const del = await app().request(`/api/videos/${ID}/renditions/${second}`, { method: 'DELETE' }, e as never);
		assert.equal(del.status, 200);
		assert.equal(e.videos.read(ID).prebuilt, undefined);
		assert.equal(e.MEDIA_PRIVATE.store.size, 0);
	});
});

describe('admin import renditions (TA-12)', () => {
	const ADMIN = 'usr_' + 'a'.repeat(32);
	beforeEach(() => clearMediaSettingsCache());
	const admin = (e: ReturnType<typeof env>, method: string, path: string, init: { json?: unknown; bytes?: number; actor?: string | null } = {}) => {
		const r = new Hono();
		r.route('/internal/admin', adminInternalRouter as never);
		const headers: Record<string, string> = {};
		if (init.actor !== null) headers['X-Admin-Actor'] = init.actor ?? ADMIN;
		let body: BodyInit | undefined;
		if (init.json !== undefined) {
			headers['Content-Type'] = 'application/json';
			body = JSON.stringify(init.json);
		} else if (init.bytes !== undefined) body = new Uint8Array(init.bytes);
		return r.request(`/internal/admin/import${path}`, { method, headers, body }, e as never);
	};

	for (const fault of ['missing storage', 'timeout', 'transient video read', 'transient staging read']) {
		it(`identifies the failing rendition hop for ${fault}`, async () => {
			const e = env();
			const staged = await admin(e, 'POST', `/videos/${ID}/renditions`, { json: PLAN });
			const { result } = await staged.json() as { result: { stagingId: string } };
			if (fault === 'missing storage') Reflect.deleteProperty(e, 'MEDIA_PRIVATE');
			else if (fault === 'timeout') e.MEDIA_PRIVATE.get = async () => { throw new DOMException('fixture', 'TimeoutError'); };
			else {
				const bucket = fault === 'transient video read' ? e.videos : e.MEDIA_PRIVATE;
				bucket.get = async () => { throw new Error('Network connection lost.'); };
			}
			const response = await admin(e, 'PUT', `/videos/${ID}/renditions/${result.stagingId}/files/360p/index.m3u8`, { bytes: 4 });
			assert.equal(response.status, 503);
			assert.equal(response.headers.get('X-Import-Failure-Hop'), fault === 'timeout' ? 'timeout' : 'r2');
			if (fault !== 'missing storage') {
				assert.equal(response.headers.get('X-Error-Expected'), 'busy');
				assert.ok(Number(response.headers.get('Retry-After')) > 0);
			}
		});
	}

	it('stages for a video the admin does not own, takes the files, completes; the first transcode carries it', async () => {
		const e = env();
		assert.notEqual(e.videos.read(ID).userId, ADMIN);
		const res = await admin(e, 'POST', `/videos/${ID}/renditions`, { json: PLAN });
		assert.equal(res.status, 201);
		const staged = ((await res.json()) as any).result;
		assert.equal(staged.status, 'uploading');
		assert.equal(staged.maxFileBytes, PREBUILT_LIMITS.maxFileBytes);
		const manifest = JSON.parse(String(e.MEDIA_PRIVATE.store.get(manifestKey(ID, staged.stagingId))!.body));
		assert.equal(manifest.createdBy, ADMIN);

		const early = await admin(e, 'POST', `/videos/${ID}/renditions/${staged.stagingId}/complete`);
		assert.equal(early.status, 409);
		assert.deepEqual(await early.json(), { success: false, code: 'files_missing', error: 'files_missing', missing: FILES.map((f) => f.path) });
		assert.equal((await admin(e, 'PUT', `/videos/${ID}/renditions/${staged.stagingId}/files/360p/index.m3u8`, { bytes: 3 })).status, 400);
		for (const f of FILES) assert.equal((await admin(e, 'PUT', `/videos/${ID}/renditions/${staged.stagingId}/files/${f.path}`, { bytes: f.bytes })).status, 204);
		const done = await admin(e, 'POST', `/videos/${ID}/renditions/${staged.stagingId}/complete`);
		assert.equal(done.status, 200);
		assert.equal(((await done.json()) as any).result.status, 'ready');

		const before = (await (await admin(e, 'GET', `/videos/${ID}/delivery`)).json()) as any;
		assert.equal(before.result.staging.status, 'ready');
		assert.equal(before.result.r2, null);
		assert.equal((await enqueueTranscode(e as never, ID, 'upload')).queued, true);
		assert.deepEqual((e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage).prebuilt, { stagingId: staged.stagingId, rungs: ['360p'] });
	});

	it('needs the importing admin for staging, a known video, and refuses once the transcode started', async () => {
		assert.equal((await admin(env(), 'POST', `/videos/${ID}/renditions`, { json: PLAN, actor: null })).status, 400);
		assert.equal((await admin(env(), 'POST', `/videos/missing/renditions`, { json: PLAN })).status, 404);
		const late = await admin(env({ r2: { status: 'transcoding', jobId: 'j', rev: 'abcdefgh12345678', access: 'priv', attempts: 1, queuedAt: 'x' } }), 'POST', `/videos/${ID}/renditions`, { json: PLAN });
		assert.equal(late.status, 409);
		assert.equal(((await late.json()) as any).code, 'too_late');
		const bad = await admin(env(), 'POST', `/videos/${ID}/renditions`, { json: { rungs: ['4k'], files: FILES } });
		assert.equal(bad.status, 400);
	});

	it('cancel drops the files; the server then encodes', async () => {
		const e = env();
		const staged = ((await (await admin(e, 'POST', `/videos/${ID}/renditions`, { json: PLAN })).json()) as any).result;
		assert.equal((await admin(e, 'DELETE', `/videos/${ID}/renditions/${staged.stagingId}`)).status, 200);
		assert.equal(e.videos.read(ID).prebuilt, undefined);
		assert.equal(e.MEDIA_PRIVATE.store.size, 0);
	});

	it('delivery says whether R2 takes the channel or video, and what the transcode did with the renditions', async () => {
		const e = env({ channelId: 'chB', r2: { status: 'ready', jobId: 'j', rev: 'abcdefgh12345678', access: 'priv', attempts: 1, queuedAt: 'x', result: { prebuilt: { used: false, reason: 'keyframes', rung: '720p' } } } });
		await e.global_settings.put(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_MEDIA_SETTINGS, channels: { chB: { ingest: ['bunny'] } } }));
		const channel = (await (await admin(e, 'GET', '/channels/chB/delivery')).json()) as any;
		assert.equal(channel.result.takesRenditions, false);
		assert.equal(((await (await admin(e, 'GET', '/channels/chA/delivery')).json()) as any).result.takesRenditions, true);
		const video = ((await (await admin(e, 'GET', `/videos/${ID}/delivery`)).json()) as any).result;
		assert.deepEqual(video, { takesRenditions: false, staging: null, r2: { status: 'ready', prebuilt: { used: false, reason: 'keyframes', rung: '720p' } } });
		// A video that names its providers follows them, whatever the channel says now
		const named = env({ channelId: 'chB', media: { providers: { r2: { status: 'pending' } } } });
		await named.global_settings.put(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_MEDIA_SETTINGS, channels: { chB: { ingest: ['bunny'] } } }));
		assert.equal(((await (await admin(named, 'GET', `/videos/${ID}/delivery`)).json()) as any).result.takesRenditions, true);
	});
});

describe('single-file renditions in parts (stream.mp4 above one PUT)', () => {
	beforeEach(() => clearDeliverySettingsCache());
	const P = PREBUILT_LIMITS.partBytes;
	const BIG = P + 10;
	const SINGLE = {
		rungs: ['360p', 'audio'],
		files: [
			{ path: '360p/index.m3u8', bytes: 4 },
			{ path: '360p/stream.mp4', bytes: BIG },
			{ path: 'audio/index.m3u8', bytes: 4 },
			{ path: 'audio/stream.mp4', bytes: 7 },
		],
	};
	const putPart = (e: ReturnType<typeof env>, id: string, path: string, bytes: number, part?: string) =>
		app().request(`/api/videos/${ID}/renditions/${id}/files/${path}${part ? `?part=${part}` : ''}`, { method: 'PUT', body: new Uint8Array(bytes) }, e as never);

	it('takes each part at its exact size, counts the file complete only with every part, and hands the audio rendition on', async () => {
		const e = env();
		const res = await app().request(`/api/videos/${ID}/renditions`, json(SINGLE), e as never);
		assert.equal(res.status, 201);
		const data = ((await res.json()) as any).data;
		assert.equal(data.partBytes, P);
		const id = data.stagingId;

		// A file above one PUT needs its part number, within 1…n, each at its size
		const whole = await putPart(e, id, '360p/stream.mp4', 10);
		assert.equal(whole.status, 400);
		assert.match(JSON.stringify(await whole.json()), /part_required/);
		assert.equal((await putPart(e, id, '360p/stream.mp4', 10, '3')).status, 400);
		assert.equal((await putPart(e, id, '360p/stream.mp4', 10, '0')).status, 400);
		assert.equal((await putPart(e, id, '360p/stream.mp4', 11, '2')).status, 400);
		// A file of one PUT takes no part number
		assert.equal((await putPart(e, id, 'audio/stream.mp4', 7, '1')).status, 400);

		for (const [path, bytes] of [['360p/index.m3u8', 4], ['audio/index.m3u8', 4], ['audio/stream.mp4', 7]] as const) assert.equal((await putPart(e, id, path, bytes)).status, 204);
		assert.equal((await putPart(e, id, '360p/stream.mp4', 10, '2')).status, 204);
		const missing = await app().request(`/api/videos/${ID}/renditions/${id}/complete`, { method: 'POST' }, e as never);
		assert.equal(missing.status, 409);
		assert.deepEqual(((await missing.json()) as any).missing, ['360p/stream.mp4']);

		assert.equal((await putPart(e, id, '360p/stream.mp4', P, '1')).status, 204);
		assert.ok(e.MEDIA_PRIVATE.store.has(prebuiltPartKey(ID, id, '360p/stream.mp4', 1)));
		assert.ok(!e.MEDIA_PRIVATE.store.has(`${prebuiltStagingPrefix(ID, id)}360p/stream.mp4`));
		assert.equal((await stagedSizes(e.MEDIA_PRIVATE, ID, id)).get('360p/stream.mp4'), BIG);
		const done = await app().request(`/api/videos/${ID}/renditions/${id}/complete`, { method: 'POST' }, e as never);
		assert.equal(done.status, 200);

		assert.equal((await enqueueTranscode(e as never, ID, 'upload')).queued, true);
		assert.deepEqual((e.TRANSCODE_QUEUE.messages[0] as TranscodeJobMessage).prebuilt, { stagingId: id, rungs: ['360p', 'audio'] });

		// Cancel drops the parts too
		const e2 = env();
		const id2 = ((await (await app().request(`/api/videos/${ID}/renditions`, json(SINGLE), e2 as never)).json()) as any).data.stagingId;
		assert.equal((await putPart(e2, id2, '360p/stream.mp4', 10, '2')).status, 204);
		assert.equal((await app().request(`/api/videos/${ID}/renditions/${id2}`, { method: 'DELETE' }, e2 as never)).status, 200);
		assert.equal([...e2.MEDIA_PRIVATE.store.keys()].filter((k) => k.includes('/_parts/')).length, 0);
	});
});

describe('rendition file bodies', () => {
	const stream = (...chunks: number[]) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const n of chunks) controller.enqueue(new Uint8Array(n));
				controller.close();
			},
		});
	it('reads at most the declared size, whatever the length header says', async () => {
		assert.equal((await readAtMost(stream(2, 3), 5))?.byteLength, 5);
		assert.equal((await readAtMost(stream(2, 2), 5))?.byteLength, 4);
		assert.equal(await readAtMost(stream(4, 4, 4), 5), null);
		assert.equal((await readAtMost(null, 5))?.byteLength, 0);
	});
	describe('streamed into R2 (FixedLengthStream, as in a Worker)', () => {
		/** workerd's FixedLengthStream: a write past the length or a close short of it fails the stream. */
		class FakeFixedLength extends TransformStream<Uint8Array, Uint8Array> {
			constructor(length: number) {
				let seen = 0;
				super({
					transform(chunk, controller) {
						seen += chunk.byteLength;
						if (seen > length) throw new TypeError('too long');
						controller.enqueue(chunk);
					},
					flush() {
						if (seen !== length) throw new TypeError('too short');
					},
				});
			}
		}
		/** Reads the stream it is given, like R2's put, and keeps the bytes. */
		class StreamBucket {
			store = new Map<string, number>();
			fail: Error | null = null;
			async put(key: string, value: ReadableStream<Uint8Array>) {
				if (this.fail) throw this.fail;
				let n = 0;
				for await (const chunk of value as unknown as AsyncIterable<Uint8Array>) n += chunk.byteLength;
				this.store.set(key, n);
				return { key };
			}
			async delete(key: string) {
				this.store.delete(key);
			}
		}
		const g = globalThis as { FixedLengthStream?: unknown };
		const withFixed = async (run: () => Promise<void>) => {
			g.FixedLengthStream = FakeFixedLength;
			try {
				await run();
			} finally {
				delete g.FixedLengthStream;
			}
		};
		it('stores a body of exactly the declared size without buffering it', () =>
			withFixed(async () => {
				const b = new StreamBucket();
				assert.equal(await storeExactly(b as never, 'k', stream(2, 3), 5), true);
				assert.equal(b.store.get('k'), 5);
			}));
		it('a longer or shorter body is size_mismatch and nothing is stored', () =>
			withFixed(async () => {
				const b = new StreamBucket();
				assert.equal(await storeExactly(b as never, 'k', stream(4, 4), 5), false);
				assert.equal(await storeExactly(b as never, 'k', stream(2), 5), false);
				assert.equal(b.store.has('k'), false);
			}));
		it('an R2 failure is thrown, not blamed on the body', () =>
			withFixed(async () => {
				const b = new StreamBucket();
				b.fail = new Error('R2 10001');
				await assert.rejects(storeExactly(b as never, 'k', stream(5), 5), /R2 10001/);
			}));
	});
	it('a body longer than declared is refused without a length header', async () => {
		const e = env();
		const id = (await stage(e)).body.data.stagingId;
		const res = await app().request(`/api/videos/${ID}/renditions/${id}/files/360p/init.mp4`, { method: 'PUT', body: stream(2, 2), duplex: 'half' } as RequestInit, e as never);
		assert.equal(res.status, 400);
		assert.equal([...e.MEDIA_PRIVATE.store.keys()].some((k) => k.endsWith('360p/init.mp4')), false);
	});
});

describe('plan checks', () => {
	it('known rungs, a playlist per rung, safe paths, sizes within limits', () => {
		assert.equal(checkPlan(PLAN).ok, true);
		assert.equal((checkPlan({ ...PLAN, rungs: ['4k'] }) as any).error, 'invalid_rungs');
		assert.equal((checkPlan({ ...PLAN, rungs: ['360p', '360p'] }) as any).error, 'invalid_rungs');
		assert.equal((checkPlan({ ...PLAN, files: FILES.slice(1) }) as any).detail, '360p/index.m3u8');
		assert.equal((checkPlan({ ...PLAN, files: [...FILES, { path: '360p/../x', bytes: 1 }] }) as any).error, 'invalid_files');
		assert.equal((checkPlan({ ...PLAN, files: [...FILES, { path: '720p/init.mp4', bytes: 1 }] }) as any).error, 'invalid_files');
		assert.equal((checkPlan({ ...PLAN, files: [...FILES, { path: '360p/big.m4s', bytes: PREBUILT_LIMITS.maxFileBytes + 1 }] }) as any).error, 'invalid_files');
		assert.equal((checkPlan({ ...PLAN, encoder: '<script>' }) as any).error, 'invalid_encoder');
		assert.equal((checkPlan({ ...PLAN, encoder: '' }) as any).error, 'invalid_encoder');
		assert.equal((checkPlan({ ...PLAN, encoder: '   ' }) as any).error, 'invalid_encoder');
		assert.equal((checkPlan({ ...PLAN, encoder: 'a'.repeat(121) }) as any).error, 'invalid_encoder');
		assert.equal((checkPlan({ ...PLAN, encoder: 'Al Ummah Now Tools 2026.12.10\nffmpeg libx264' }) as any).error, 'invalid_encoder');
		// Real Tools and desktop Studio encoder labels include commas and can exceed 60 chars with build suffixes
		assert.equal(checkPlan({ ...PLAN, encoder: 'Al Ummah Now Tools 2026.12.10, ffmpeg libx264' }).ok, true);
		assert.equal(checkPlan({ ...PLAN, encoder: 'Al Ummah Now Tools 2026.12.10.1+abc1234, ffmpeg h264_videotoolbox' }).ok, true);
		assert.equal(checkPlan({ ...PLAN, encoder: 'Al Ummah Now Studio 0.1.11 (Windows)' }).ok, true);
	});

	it('single-file renditions and the shared audio rendition', () => {
		const single = { rungs: ['360p', '720p', 'audio'], files: ['360p', '720p', 'audio'].flatMap((r) => [{ path: `${r}/index.m3u8`, bytes: 400 }, { path: `${r}/stream.mp4`, bytes: PREBUILT_LIMITS.maxFileBytes * 20 }]) };
		const ok = checkPlan(single);
		assert.equal(ok.ok, true, JSON.stringify(ok));
		// stream.mp4 may pass one PUT, up to what one R2 PUT of the server's own encode holds; nothing else may
		assert.equal((checkPlan({ ...single, files: [...single.files.slice(0, 5), { path: 'audio/stream.mp4', bytes: PREBUILT_LIMITS.maxSingleFileBytes + 1 }] }) as any).error, 'invalid_files');
		assert.equal((checkPlan({ ...PLAN, files: [...FILES, { path: '360p/seg_00002.m4s', bytes: PREBUILT_LIMITS.maxFileBytes * 2 }] }) as any).error, 'invalid_files');
		// The audio rendition needs its playlist, and never comes alone
		assert.equal((checkPlan({ ...single, files: single.files.filter((f) => f.path !== 'audio/index.m3u8') }) as any).detail, 'audio/index.m3u8');
		assert.equal((checkPlan({ rungs: ['audio'], files: [{ path: 'audio/index.m3u8', bytes: 4 }] }) as any).error, 'invalid_rungs');
		assert.equal((checkPlan({ ...single, rungs: ['360p', '720p', 'audio', 'video'] }) as any).error, 'invalid_rungs');
	});

	it('parts: one PUT up to maxFileBytes, then partBytes each and the rest last', () => {
		const P = PREBUILT_LIMITS.partBytes;
		assert.equal(prebuiltParts(PREBUILT_LIMITS.maxFileBytes).count, 1);
		const p = prebuiltParts(P * 2 + 5);
		assert.equal(p.count, 3);
		assert.deepEqual([p.size(1), p.size(2), p.size(3)], [P, P, 5]);
		assert.equal(prebuiltPartKey(ID, '0123456789abcdef', '720p/stream.mp4', 2), `staging/${ID}/0123456789abcdef/_parts/720p/stream.mp4/00002`);
	});

	it('the result keeps only a known rejection reason', () => {
		const base = { rungs: [], objects: 0, bytes: 0, durationSeconds: 0, source: { width: 1, height: 1, durationSeconds: 0, bytes: 0, hasAudio: false }, timings: { downloadMs: 0, transcodeMs: 0, uploadMs: 0, totalMs: 0 }, thumbnail: 't' };
		assert.deepEqual(withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'size', rung: '720p' } } as never).prebuilt, { used: false, reason: 'size', rung: '720p' });
		assert.deepEqual(withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'rm -rf' } } as never).prebuilt, { used: false, reason: 'error' });
		assert.deepEqual(withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'byte_ranges', rung: 'audio' } } as never).prebuilt, { used: false, reason: 'byte_ranges', rung: 'audio' });
		assert.equal(withPrebuiltOutcome(base as never).prebuilt, undefined);
	});

	it('an unexpected failure keeps where it was and its message, scrubbed and cut (#2557)', () => {
		const base = { rungs: [], objects: 0, bytes: 0, durationSeconds: 0, source: { width: 1, height: 1, durationSeconds: 0, bytes: 0, hasAudio: false }, timings: { downloadMs: 0, transcodeMs: 0, uploadMs: 0, totalMs: 0 }, thumbnail: 't' };
		const kept = withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503 from https://staging.internal/x?token=secret' } } as never).prebuilt;
		assert.deepEqual(kept, { used: false, reason: 'error', rung: '1080p', at: '1080p/stream.mp4', detail: 'staged 1080p/stream.mp4 HTTP 503 from https://staging.internal/…' });
		const long = withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'error', at: 'a'.repeat(400), detail: 'd'.repeat(900) } } as never).prebuilt!;
		assert.equal(long.at!.length, 120);
		assert.equal(long.detail!.length, 200);
		// Used: nothing else is kept; blank texts are dropped
		assert.deepEqual(withPrebuiltOutcome({ ...base, prebuilt: { used: true, detail: 'x', at: 'y' } } as never).prebuilt, { used: true });
		assert.deepEqual(withPrebuiltOutcome({ ...base, prebuilt: { used: false, reason: 'decode', rung: '720p', at: '  ', detail: '' } } as never).prebuilt, { used: false, reason: 'decode', rung: '720p' });
	});
});

describe('staging sweep', () => {
	it('deletes old staged uploads nobody uses, keeps current ones and queued ones for a week', async () => {
		const e = env();
		const old = new Date(Date.now() - PREBUILT_LIMITS.staleAfterMs - 60_000);
		const add = async (id: string) => {
			await e.MEDIA_PRIVATE.put(manifestKey(ID, id), '{}');
			await e.MEDIA_PRIVATE.put(`${prebuiltStagingPrefix(ID, id)}360p/init.mp4`, 'abc');
			for (const k of e.MEDIA_PRIVATE.store.keys()) if (k.includes(id)) e.MEDIA_PRIVATE.store.get(k)!.uploaded = old;
		};
		await add('aaaaaaaaaaaaaaaa'); // orphan: the video points elsewhere
		// with a single-file rendition uploaded in parts: the parts go with it
		await e.MEDIA_PRIVATE.put(prebuiltPartKey(ID, 'aaaaaaaaaaaaaaaa', '360p/stream.mp4', 1), 'abcd');
		for (const k of e.MEDIA_PRIVATE.store.keys()) if (k.includes('aaaa')) e.MEDIA_PRIVATE.store.get(k)!.uploaded = old;
		await add('bbbbbbbbbbbbbbbb'); // queued to a job 2 days ago: kept
		const v = e.videos.read(ID);
		v.prebuilt = { stagingId: 'bbbbbbbbbbbbbbbb', status: 'queued', rungs: ['360p'], files: 1, bytes: 3, createdAt: old.toISOString() };
		await e.videos.put(ID, JSON.stringify(v));
		const r = await sweepStaging(e as never);
		assert.equal(r.deleted, 3);
		assert.equal([...e.MEDIA_PRIVATE.store.keys()].some((k) => k.includes('aaaa')), false);
		assert.equal([...e.MEDIA_PRIVATE.store.keys()].some((k) => k.includes('/_parts/')), false);
		assert.equal([...e.MEDIA_PRIVATE.store.keys()].some((k) => k.includes('bbbb')), true);
		// Past a week the queued one goes too, and the video forgets it
		const r2 = await sweepStaging(e as never, Date.now() + 8 * 24 * 3600 * 1000);
		assert.equal(r2.deleted, 2);
		assert.equal(e.videos.read(ID).prebuilt, undefined);
	});
});
