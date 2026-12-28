/** Bunny loses an upload: it goes on in our own storage, and a queued job gives Bunny the whole file (lib/uploads/bunny-lost.ts, bunny-send.ts). */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { originalPartKey } from '@al-ummah/shared-types';
import { Hono } from 'hono';
import { clearTusSessionCache, createTusRouter, TusUploadGate } from '../src/endpoints/video/tus/tusProxy';
import { getJob, listJobs, retryJob } from '../src/lib/admin/jobs';
import { sweepOriginalsPage } from '../src/lib/media/originals';
import { initialMedia } from '../src/lib/media/refs';
import { usableBunnyRef } from '../src/lib/media/source-changed';
import { runProcessingCheck, sweepProcessingVideos, syncVideoFromBunny } from '../src/lib/processing/loop';
import { publicVideoFields } from '../src/lib/transformations';
import { bunnySendJobId, goOnInOwnStorage } from '../src/lib/uploads/bunny-lost';
import { runBunnySendStep, SEND_LIMITS } from '../src/lib/uploads/bunny-send';
import { sweepStalledUploads } from '../src/lib/uploads/lifecycle';
import { drainJobs, JobsQueue, MemoryBucket, MemoryQueue, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

// Workers' FixedLengthStream, for Node (length checks are the runtime's job)
(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() {
		return new TransformStream();
	}
};

const PIECE = 1000;
const FILE = Uint8Array.from({ length: 4 * PIECE }, (_, i) => (i * 31 + (i >> 8)) & 255);
const realFetch = globalThis.fetch;

/** The originals bucket: bytes, ranges and conditional writes. */
class Parts {
	store = new Map<string, { bytes: Uint8Array; uploaded: Date }>();
	largestRead = 0;
	async put(key: string, body: BodyInit, o?: R2PutOptions) {
		if ((o?.onlyIf as R2Conditional | undefined)?.etagDoesNotMatch === '*' && this.store.has(key)) return null;
		this.store.set(key, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), uploaded: new Date() });
		return { key };
	}
	async head(key: string) {
		const o = this.store.get(key);
		return o ? { key, size: o.bytes.length } : null;
	}
	async get(key: string, o?: { range?: { offset: number; length: number } }) {
		const found = this.store.get(key);
		if (!found) return null;
		const bytes = o?.range ? found.bytes.slice(o.range.offset, o.range.offset + o.range.length) : found.bytes;
		this.largestRead = Math.max(this.largestRead, bytes.length);
		return { body: new Response(bytes).body!, json: async () => JSON.parse(new TextDecoder().decode(bytes)) };
	}
	async list({ prefix = '' }: R2ListOptions) {
		const objects = [...this.store].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
		return { objects: objects.map(([key, o]) => ({ key, size: o.bytes.length, uploaded: o.uploaded })), truncated: false };
	}
	async delete(keys: string | string[]) {
		for (const key of [keys].flat()) this.store.delete(key);
	}
}

/** Bunny: its videos and their uploads. */
function fakeBunny() {
	const b = {
		videos: new Map<string, { status: number }>([['g0', { status: 0 }]]),
		uploads: new Map<string, { guid: string; data: Uint8Array; size: number }>(),
		created: 0,
		deleted: [] as string[],
		patches: [] as number[],
		/** Answers for the next PATCHes, instead of taking them */
		refuse: [] as number[],
		/** Every byte came, but Bunny says so only later */
		late: false,
		lose(video = false) {
			b.uploads.clear();
			if (video) b.videos.clear();
		},
		/** What Bunny holds of its newest upload */
		held: () => [...b.uploads.values()].at(-1)!,
	};
	globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(String(input));
		const method = init.method ?? 'GET';
		const headers = new Headers(init.headers);
		const api = /^\/library\/123\/(videos|collections)(?:\/([^/]+))?$/.exec(url.pathname);
		if (api?.[1] === 'collections') return Response.json({ guid: 'c1', items: [] });
		if (api) {
			if (method === 'POST' && !api[2]) {
				const guid = `new${++b.created}`;
				b.videos.set(guid, { status: 0 });
				return Response.json({ guid });
			}
			const video = b.videos.get(api[2]!);
			if (!video) return new Response(null, { status: 404 });
			if (method === 'DELETE') {
				b.videos.delete(api[2]!);
				b.deleted.push(api[2]!);
			}
			return Response.json({ guid: api[2], collectionId: 'c1', ...video });
		}
		if (url.pathname === '/tusupload' && method === 'POST') {
			const guid = headers.get('VideoId')!;
			if (!b.videos.has(guid)) return new Response(null, { status: 404 });
			const path = `/tusupload/u${b.uploads.size + 1}-${b.patches.length}`;
			b.uploads.set(path, { guid, data: new Uint8Array(), size: Number(headers.get('Upload-Length')) });
			return new Response(null, { status: 201, headers: { Location: path } });
		}
		const upload = b.uploads.get(url.pathname);
		const body = init.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array();
		if (!upload) return new Response(null, { status: 404 });
		if (method === 'HEAD') return new Response(null, { headers: { 'Upload-Offset': String(upload.data.length) } });
		assert.equal(method, 'PATCH');
		const refused = b.refuse.shift();
		if (refused === 404 || refused === 410) b.lose();
		if (refused) return new Response(null, { status: refused });
		if (Number(headers.get('Upload-Offset')) !== upload.data.length) return new Response(null, { status: 409 });
		b.patches.push(body.length);
		upload.data = new Uint8Array([...upload.data, ...body]);
		if (upload.data.length === upload.size && !b.late) b.videos.get(upload.guid)!.status = 1;
		return new Response(null, { status: 204, headers: { 'Upload-Offset': String(upload.data.length) } });
	}) as typeof fetch;
	return b;
}

function setup() {
	clearTusSessionCache();
	const kv = new Map<string, string>([['tus:session:s1', JSON.stringify({ videoId: 'vid', userId: 'alice', channelId: 'ch' })]]);
	const videos = new MemoryBucket({
		vid: videoFixture({
			id: 'vid', userId: 'alice', channelId: 'ch', title: 'Lesson', uploadStatus: 'uploading', fileSize: FILE.length, bunnyLibraryId: 123,
			playUrl: 'https://vz-a.b-cdn.net/g0/playlist.m3u8', media: initialMedia(['bunny'], { videoId: 'vid', bunnyGuid: 'g0', bunnyLibraryId: 123 }),
		}),
	});
	const parts = new Parts();
	const env = {
		videos, channels: new MemoryBucket(), profiles: new MemoryBucket(), global_settings: new MemoryBucket(),
		TUS_SESSIONS: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) },
		queue: new MemoryQueue(), PROCESSING_CHECK_QUEUE: new MemoryQueue(), ADMIN_JOBS_QUEUE: new JobsQueue(), SEARCH_DB: new SqliteD1(), MEDIA_ORIGINALS: parts,
		'bunny-stream-key': 'k', bunny_stream_library_id: '123', bunny_hostname: 'vz-a.b-cdn.net',
	} as any;
	const app = new Hono();
	app.use('*', async (c, next) => {
		c.set('userId' as never, 'alice' as never);
		c.set('auth' as never, { userId: 'alice' } as never);
		await next();
	});
	app.route('/api/videos/tus', createTusRouter());
	const tus = (path: string, method: string, headers: Record<string, string> = {}, body?: Uint8Array) =>
		app.request(`/api/videos/tus${path}`, { method, headers: { 'Tus-Resumable': '1.0.0', ...headers }, body: body as BodyInit }, env);
	let id = '';
	const h = {
		env, videos, parts, tus,
		get key() { return id.split('.')[0]!; },
		get id() { return id; },
		record: () => videos.read('vid') as any,
		create: async () => {
			const res = await tus('', 'POST', { 'Upload-Length': String(FILE.length), 'Upload-Metadata': `tusSessionId ${btoa('s1')}` });
			assert.equal(res.status, 201);
			id = res.headers.get('Location')!.split('/').pop()!;
		},
		patch: (at: number, length = PIECE) => tus(`/${id}`, 'PATCH', { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(at), 'Content-Length': String(length) }, FILE.slice(at, at + length)),
		head: async () => {
			const res = await tus(`/${id}`, 'HEAD');
			return [res.status, Number(res.headers.get('Upload-Offset') ?? NaN)];
		},
		/** Goes on from where the server says, to the end */
		rest: async () => {
			for (let [status, at] = await h.head(); at < FILE.length; at += PIECE) {
				assert.equal(status, 200);
				assert.equal((await h.patch(at, Math.min(PIECE, FILE.length - at))).status, 204);
			}
		},
		job: () => getJob(env, bunnySendJobId(h.key)),
		/** The job's steps in small pieces, until it ends */
		send: async (params?: Record<string, unknown>, steps = 50) => {
			let p = params ?? (await h.job())!.params;
			const notes: (string | null | undefined)[] = [];
			for (let i = 0; i < steps; i++) {
				const out = (await runBunnySendStep(env, { targetId: 'vid', params: p }, { pieceBytes: 700, stepMs: 1000, stepParts: 2 })) as any;
				if (out.done) return { result: out.result, params: p, notes };
				p = out.params;
				notes.push(out.note);
			}
			return { result: null, params: p, notes };
		},
	};
	return h;
}

describe('Bunny loses an unfinished upload', () => {
	let bunny: ReturnType<typeof fakeBunny>;
	beforeEach(() => { bunny = fakeBunny(); });
	afterEach(() => { globalThis.fetch = realFetch; });

	for (const status of [404, 410]) {
		it(`in the middle (${status}): the same upload goes on from the bytes held, and Bunny gets the whole file afterwards`, async () => {
			const h = setup();
			await h.create();
			assert.equal((await h.patch(0)).status, 204);
			bunny.refuse.push(status);
			const lost = await h.patch(PIECE);
			assert.equal(lost.status, 503, 'the client asks where to go on');
			assert.ok(lost.headers.get('Retry-After'));
			assert.deepEqual(await h.head(), [200, 2 * PIECE], 'nothing that arrived is asked for again');
			assert.equal(h.record().uploadStatus, 'uploading');
			assert.equal(h.record().processingIssue, undefined);
			await h.rest();

			assert.equal(h.record().uploadStatus, 'processing');
			assert.equal(usableBunnyRef(h.record()), null, 'nothing is read from Bunny yet');
			assert.equal('bunnyCopy' in publicVideoFields(h.record()), false);
			assert.deepEqual((await listJobs(h.env, { targetKind: 'video', targetId: 'vid' })).map((j) => [j.id, j.kind, j.status]), [[`bunny-copy-${h.key}`, 'media.send-to-bunny', 'queued']]);
			await drainJobs(h.env);
			assert.equal((await h.job())?.status, 'succeeded');
			assert.deepEqual(bunny.held().data, FILE);
			assert.deepEqual([...bunny.videos.keys()], ['g0'], 'the Bunny video was still there: it is used again');
			assert.equal(h.record().bunnyCopy, undefined);
			assert.equal(usableBunnyRef(h.record()), 'g0');
			assert.equal(h.env.PROCESSING_CHECK_QUEUE.messages.length, 1, 'normal processing starts once Bunny has the file');
		});
	}

	it('at the last part: the upload is complete, no byte is sent twice by the client', async () => {
		const h = setup();
		await h.create();
		for (const at of [0, 1, 2]) assert.equal((await h.patch(at * PIECE)).status, 204);
		bunny.refuse.push(404);
		assert.equal((await h.patch(3 * PIECE)).status, 503);
		assert.deepEqual(await h.head(), [200, FILE.length]);
		assert.equal(h.record().uploadStatus, 'processing');
		await drainJobs(h.env);
		assert.deepEqual(bunny.held().data, FILE);
	});

	it('Bunny lost its video too: a new one takes its place under the same video, and only one stays', async () => {
		const h = setup();
		await h.create();
		await h.patch(0);
		bunny.lose(true);
		assert.deepEqual(await h.head(), [200, PIECE], 'HEAD alone finds out');
		await h.rest();
		await drainJobs(h.env);
		assert.deepEqual([...bunny.videos.keys()], ['new1']);
		const { media, playUrl, id } = h.record();
		assert.deepEqual([id, media.providers.bunny.ref, playUrl], ['vid', 'new1', 'https://vz-a.b-cdn.net/new1/playlist.m3u8']);
		assert.deepEqual(bunny.held().data, FILE);
	});

	it('a gap in our copy: goes on at the gap, and what is behind it is not taken for the whole', async () => {
		const h = setup();
		await h.create();
		for (const at of [0, 1, 2]) await h.patch(at * PIECE);
		h.parts.store.delete(originalPartKey('vid', h.key, PIECE));
		bunny.lose();
		assert.deepEqual(await h.head(), [200, PIECE]);
		// The part that ends at 3000 is there, the one before it is not
		const behind = await h.patch(3 * PIECE);
		assert.equal(behind.status, 409);
		assert.equal(behind.headers.get('Upload-Offset'), String(PIECE));
		assert.equal((await h.patch(PIECE)).status, 204);
		assert.deepEqual(await h.head(), [200, 3 * PIECE], 'the part behind the gap counts again');
		await h.rest();
		await drainJobs(h.env);
		assert.deepEqual(bunny.held().data, FILE);
	});

	for (const seenBy of ['sweep', 'head'] as const) it(`a gap, and the upload's gate remembers the end of the copy: its parts are listed once Bunny lost it (seen by ${seenBy})`, async () => {
		const h = setup();
		const gate = new TusUploadGate({ waitUntil() {} } as unknown as DurableObjectState, h.env);
		h.env.TUS_UPLOAD_GATE = { idFromName: (id: string) => id, get: () => gate };
		await h.create();
		for (const at of [0, 1, 2]) assert.equal((await h.patch(at * PIECE)).status, 204);
		h.parts.store.delete(originalPartKey('vid', h.key, PIECE));
		bunny.lose();
		if (seenBy === 'sweep') {
			assert.equal(await goOnInOwnStorage(h.env, 'vid', h.key), true);
			const behind = await h.patch(3 * PIECE);
			assert.deepEqual([behind.status, behind.headers.get('Upload-Offset')], [409, String(PIECE)]);
		} else assert.deepEqual(await h.head(), [200, PIECE]);
		assert.equal((await h.patch(PIECE)).status, 204);
		await h.rest();
		await drainJobs(h.env);
		assert.deepEqual(bunny.held().data, FILE);
	});

	it('a gap found when the file is to be sent: the creator is asked for it once, Bunny gets nothing', async () => {
		const h = setup();
		await h.create();
		await h.patch(0);
		bunny.lose();
		await h.head();
		await h.rest();
		h.parts.store.delete(originalPartKey('vid', h.key, 2 * PIECE));
		await drainJobs(h.env);
		assert.equal((await h.job())?.status, 'succeeded');
		assert.deepEqual([h.record().uploadStatus, h.record().processingIssue.kind], ['failed', 'needs_reupload']);
		assert.equal(bunny.uploads.size, 0);
		// The file comes again: a new upload in our own target, with a send of its own
		await h.create();
		assert.equal(h.record().tusUpload.target, 'r2');
		assert.equal(h.record().bunnyCopy.uploadKey, h.key);
	});

	it('the hourly sweep finds out about an upload nobody asks for, and leaves it open', async () => {
		const h = setup();
		await h.create();
		await h.patch(0);
		bunny.lose();
		h.env.SEARCH_DB.prepare("INSERT INTO content_ownership (kind, id, owner_id, channel_id, upload_status, is_deleted, created_at, updated_at) VALUES ('video', 'vid', 'alice', 'ch', 'uploading', 0, 1, 1)").run();
		const before = h.record().dateModified;
		const stats = await sweepStalledUploads(h.env);
		assert.deepEqual([stats.waiting, stats.flagged, stats.errors], [1, 0, 0]);
		assert.deepEqual([h.record().tusUpload.target, h.record().uploadStatus, h.record().dateModified], ['r2', 'uploading', before], 'its 14 days go on');
	});

	it('without the queue or our own copy it stays as it was: 404', async () => {
		const h = setup();
		delete h.env.ADMIN_JOBS_QUEUE;
		await h.create();
		await h.patch(0);
		bunny.lose();
		assert.equal((await h.head())[0], 404);
	});

	it('a stopped upload, or another one of the same video, does not go on', async () => {
		const h = setup();
		await h.create();
		assert.equal(await goOnInOwnStorage(h.env, 'vid', 'other'), false);
		await h.videos.put('vid', JSON.stringify({ ...h.record(), abandoned: { at: 'x' }, isDeleted: true }));
		assert.equal(await goOnInOwnStorage(h.env, 'vid', h.key), false);
	});
});

describe('the queued send to Bunny', () => {
	let bunny: ReturnType<typeof fakeBunny>;
	let h: ReturnType<typeof setup>;
	beforeEach(async () => {
		bunny = fakeBunny();
		h = setup();
		await h.create();
		await h.patch(0);
		bunny.lose();
		await h.head();
		await h.rest();
		bunny.patches.length = 0;
	});
	afterEach(() => { globalThis.fetch = realFetch; });

	it('reads ranges, never the file, and goes on from Bunny\'s offset when a piece fails', async () => {
		h.parts.largestRead = 0;
		bunny.refuse.push(0, 0, 503);
		const { result, notes } = await h.send();
		assert.equal(result.sentBytes, FILE.length);
		assert.deepEqual(bunny.held().data, FILE);
		assert.equal(bunny.patches.reduce((a, b) => a + b, 0), FILE.length, 'no byte twice');
		assert.ok(Math.max(...bunny.patches, h.parts.largestRead) <= 700);
		assert.ok(notes.some((n) => /HTTP 503/.test(n ?? '')));
		assert.ok(SEND_LIMITS.pieceBytes <= 32 * 1024 * 1024);
	});

	it('a step that was cut off, or came twice, sends nothing twice and makes no second Bunny video', async () => {
		bunny.lose(true);
		const params = (await h.job())!.params;
		const [a, b] = await Promise.all([1, 2].map(() => runBunnySendStep(h.env, { targetId: 'vid', params }, { pieceBytes: 700, stepMs: 1000, stepParts: 2 })));
		assert.ok('params' in a! && 'params' in b!);
		assert.equal(bunny.videos.size, 1, 'the one that lost the race deleted its own');
		assert.equal(bunny.videos.has(h.record().media.providers.bunny.ref), true);
		// From the first step again, as after a crash
		const { result } = await h.send(params);
		assert.equal(result.sentBytes, FILE.length);
		assert.deepEqual(bunny.held().data, FILE);
		assert.equal(bunny.videos.size, 1);
		// Everything once more: Bunny has the file, so nothing moves
		const sent = bunny.patches.length;
		assert.deepEqual((await h.send(params)).result, { skipped: 'Another upload took its place' });
		assert.equal(bunny.patches.length, sent);
	});

	it('Bunny loses the new upload as well: another one, from the start of our copy', async () => {
		bunny.refuse.push(0, 404);
		const { result, params } = await h.send();
		assert.equal(result.sentBytes, FILE.length);
		assert.equal((params as any).lost, 1);
		assert.deepEqual(bunny.held().data, FILE);
	});

	it('waits until Bunny confirms the file; until then the parts stay and the creator sees processing', async () => {
		bunny.late = true;
		const { result, params, notes } = await h.send(undefined, 8);
		assert.equal(result, null);
		assert.equal(notes.at(-1), 'Bunny has not confirmed the file yet');
		assert.equal(h.record().uploadStatus, 'processing');
		// Older than every limit of the clean-up
		h.env.SEARCH_DB.prepare("UPDATE media_originals SET completed_at = '2020-01-01T00:00:00.000Z'").run();
		const window = { keepUntil: '2026-01-01T00:00:00.000Z', maxUntil: '2026-01-01T00:00:00.000Z' };
		assert.deepEqual(await sweepOriginalsPage(h.env, window, null), { deleted: 0, kept: 1, failed: 0, next: null });
		assert.ok(h.parts.store.size > 4);
		bunny.videos.get('g0')!.status = 2;
		assert.equal((await h.send(params)).result.sentBytes, FILE.length);
		// Bunny has it: swept like any other from now on
		assert.equal((await sweepOriginalsPage(h.env, window, null)).deleted, 1);
	});

	it('what Bunny says late about the lost upload changes nothing', async () => {
		const loop = { loopId: 'old', startedAt: '2026-12-01T00:00:00.000Z', attempt: 3, nextCheckAt: '2026-12-01T00:10:00.000Z' };
		await h.videos.put('vid', JSON.stringify({ ...h.record(), processingCheck: loop }));
		const before = h.record();
		for (const late of [null, { status: 5 }, { status: 6 }, { status: 4, length: 9, availableResolutions: '240p' }]) await syncVideoFromBunny(h.env, 'vid', { bunny: late });
		assert.equal((await runProcessingCheck(h.env, { kind: 'processing-check', videoId: 'vid', loopId: 'old', attempt: 3, startedAt: loop.startedAt } as any)).kind, 'drop');
		assert.deepEqual(h.record(), before);

		// The answer about the lost video arrives while the new one takes its place
		bunny.lose(true);
		const { params } = await h.send(undefined, 1);
		const real = h.videos.get.bind(h.videos);
		await h.videos.put('vid', JSON.stringify({ ...h.record(), bunnyCopy: undefined, media: before.media }));
		let swap = true;
		h.videos.get = async (key: string) => {
			const found = await real(key);
			if (key === 'vid' && swap) {
				swap = false;
				await h.videos.put('vid', JSON.stringify({ ...h.record(), media: { providers: { bunny: { ...before.media.providers.bunny, ref: 'new1' } } } }));
			}
			return found;
		};
		await syncVideoFromBunny(h.env, 'vid', { bunny: { status: 5 } });
		assert.equal(h.record().uploadStatus, 'processing');
		assert.equal(h.record().media.providers.bunny.ref, 'new1');
		assert.ok(params);
	});

	it('the video is deleted meanwhile: Bunny gets nothing, and it goes on if the video comes back', async () => {
		await h.videos.put('vid', JSON.stringify({ ...h.record(), isDeleted: true }));
		const { result, params } = await h.send(undefined, 2);
		assert.equal(result, null);
		assert.equal(bunny.uploads.size, 0);
		await h.videos.put('vid', JSON.stringify({ ...h.record(), isDeleted: false }));
		assert.equal((await h.send(params)).result.sentBytes, FILE.length);
		await h.videos.delete('vid');
		assert.deepEqual((await h.send(params)).result, { skipped: 'The video is gone' });
	});

	it('Bunny stays down: the job fails with the reason, the video still processes, and Retry finishes it', async () => {
		const job = (await h.job())!;
		h.env.SEARCH_DB.prepare('UPDATE admin_jobs SET params = ? WHERE id = ?').bind(JSON.stringify({ ...job.params, tries: 47 }), job.id).run();
		const up = globalThis.fetch;
		globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
		await drainJobs(h.env);
		const failed = (await h.job())!;
		assert.equal(failed.status, 'failed');
		assert.match(failed.lastError ?? '', /503/);
		assert.equal(h.record().uploadStatus, 'processing');
		globalThis.fetch = up;
		await retryJob(h.env, job.id);
		await drainJobs(h.env);
		assert.equal((await h.job())?.status, 'succeeded');
		assert.deepEqual(bunny.held().data, FILE);
	});

	it('the processing sweep queues a send that was never queued', async () => {
		h.env.SEARCH_DB.prepare('DELETE FROM admin_jobs').run();
		await sweepProcessingVideos(h.env, { minAgeMs: 0 });
		assert.equal((await h.job())?.status, 'queued');
	});
});

describe('Bunny loses a file it had completely', () => {
	afterEach(() => { globalThis.fetch = realFetch; });

	it('it is sent again from our original, once; lost a second time, the creator is asked', async () => {
		const bunny = fakeBunny();
		const h = setup();
		await h.create();
		for (const at of [0, 1, 2, 3]) assert.equal((await h.patch(at * PIECE)).status, 204);
		assert.equal(h.record().uploadStatus, 'processing');
		assert.equal(await h.job(), null, 'nothing was lost so far');
		bunny.lose(true);
		await syncVideoFromBunny(h.env, 'vid');
		assert.equal(h.record().uploadStatus, 'processing');
		await drainJobs(h.env);
		assert.deepEqual(bunny.held().data, FILE);
		assert.equal(h.record().media.providers.bunny.ref, 'new1');
		bunny.lose(true);
		await syncVideoFromBunny(h.env, 'vid');
		assert.equal(h.record().processingIssue?.kind, 'needs_reupload');
	});
});
