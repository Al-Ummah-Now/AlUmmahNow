/**
 * An admin's import whose channel changes hands while the importing computer still encodes: the video is opened, but
 * its first byte comes minutes or hours later. A creator invite and an admin's owner change run the same job
 * (/internal/admin/channels/:id/transfer); the import must go on after it, to the end: renditions, file, transcode.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { DEFAULT_MEDIA_SETTINGS, type TranscodeJobMessage } from '@al-ummah/shared-types';
import adminRouter from '../src/routers/admin.router';
import { clearTusSessionCache, createTusRouter } from '../src/endpoints/video/tus/tusProxy';
import { ADMIN_JOB_HANDLERS } from '../src/lib/admin/service';
import { clearDeliverySettingsCache } from '../src/lib/media/r2-delivery';
import { clearMediaSettingsCache, saveMediaSettings } from '../src/lib/media/settings';
import { runOwnershipPass } from '../src/lib/search/ownership';
import { withSearchSync } from '../src/lib/search/sync';
import { restoreDeletedVideo, softDeleteVideo } from '../src/lib/videoTrash';
import { AuthDb } from './auth-db';
import { SqliteD1 } from './search-sqlite-d1';
import { deliverScheduledJobs, MemoryBucket, MemoryQueue } from './helpers';

(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() {
		return new TransformStream();
	}
};

const ADMIN = 'usr_' + 'a'.repeat(32);
const OWNER = 'usr_' + 'b'.repeat(32);
const CREATOR = 'usr_' + 'c'.repeat(32);
const CHUNK = 1024;
const SIZE = 2 * CHUNK;
const FINGERPRINT = { name: 'lesson-01.mp4', size: SIZE, lastModified: 1762700000000, hash: 'c'.repeat(64) };
const RENDITIONS = [
	{ path: '360p/index.m3u8', bytes: 4 },
	{ path: '360p/init.mp4', bytes: 3 },
	{ path: '360p/seg_00001.m4s', bytes: 5 },
];
const R2_ONLY = { ...DEFAULT_MEDIA_SETTINGS, ingest: ['r2'], playback: { ...DEFAULT_MEDIA_SETTINGS.playback, strategy: 'priority', order: ['r2', 'bunny'] }, thumbnails: { store: 'r2' } };

/** Byte-exact bucket (originals, staged renditions). */
class Bytes {
	store = new Map<string, Uint8Array>();
	async put(key: string, value: BodyInit) {
		this.store.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
		return { key };
	}
	async get(key: string) {
		const v = this.store.get(key);
		return v ? { key, size: v.length, body: new Response(v as BodyInit).body, json: async () => JSON.parse(new TextDecoder().decode(v)) } : null;
	}
	async head(key: string) {
		const v = this.store.get(key);
		return v ? { key, size: v.length } : null;
	}
	async delete(keys: string | string[]) {
		for (const k of [keys].flat()) this.store.delete(k);
	}
	async list(o: { prefix?: string } = {}) {
		const keys = [...this.store.keys()].filter((k) => k.startsWith(o.prefix ?? '')).sort();
		return { objects: keys.map((key) => ({ key, size: this.store.get(key)!.length, uploaded: new Date() })), truncated: false };
	}
}

const realFetch = globalThis.fetch;
beforeEach(() => {
	clearMediaSettingsCache();
	clearDeliverySettingsCache();
	clearTusSessionCache();
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith('https://admin.test/internal/channel-reports/')) return Response.json({ success: true, result: { underReview: false } });
		return new Response('{}', { status: 200 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

/** A channel of `channelOwner`, and the calls admin-api and the importing computer make. */
async function importing(channelOwner: string) {
	const at = '2026-01-01T00:00:00.000Z';
	const ids = [ADMIN, OWNER, CREATOR];
	const channel = (id: string, userId: string) => ({ id, userId, email: `${userId}@example.com`, name: id, handle: id, isMain: true, dateCreated: at, dateModified: at, playlists: [], subscribers: [] });
	const profile = (id: string) => ({ id, email: `${id}@example.com`, userName: id, displayName: id, dateCreated: at, dateModified: at, channels: id === channelOwner ? ['ch1'] : id === CREATOR ? ['ch2'] : [] });
	const db = new SqliteD1();
	const kv = new Map<string, string>();
	const jobs = new MemoryQueue();
	const raw = {
		SEARCH_DB: db,
		AUTH_DB: new AuthDb(Object.fromEntries(ids.map((id) => [id, `${id}@example.com`]))),
		profiles: new MemoryBucket(Object.fromEntries(ids.map((id) => [id, profile(id)]))),
		channels: new MemoryBucket({ ch1: channel('ch1', channelOwner), ch2: channel('ch2', CREATOR) }),
		videos: new MemoryBucket(),
		playlists: new MemoryBucket(),
		community_posts: new MemoryBucket(),
		watch_history: new MemoryBucket(),
		channel_tabs: new MemoryBucket(),
		channel_sections: new MemoryBucket(),
		'upload-defaults': new MemoryBucket(),
		reports: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		TUS_SESSIONS: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) },
		queue: new MemoryQueue(),
		ADMIN_JOBS_QUEUE: jobs,
		TRANSCODE_QUEUE: new MemoryQueue(),
		PROCESSING_CHECK_QUEUE: new MemoryQueue(),
		MEDIA: new Bytes(),
		MEDIA_PRIVATE: new Bytes(),
		MEDIA_ORIGINALS: new Bytes(),
		MEDIA_PUBLIC_HOST: 'media.test',
		MEDIA_SIGN_KEY: 'sign-key',
		bunny_hostname: 'vz-test.b-cdn.net',
		'bunny-stream-key': 'test-key',
		bunny_stream_library_id: '7',
		ADMIN_API_URL: 'https://admin.test',
		INTERNAL_API_KEY: 'k',
	};
	await saveMediaSettings(raw as never, R2_ONLY as never, 'admin-1');
	for (const kind of ['video', 'channel', 'profile', 'playlist'] as const) await runOwnershipPass(raw as never, kind, { maxPages: 10 });
	for (const id of ids) db.db.prepare(`INSERT OR IGNORE INTO creator_tier_assignments (user_id, tier_id, source, assigned_by, assigned_at) VALUES (?, 'unlimited', 'admin', 'test', ?)`).run(id, at);
	const pending: Promise<unknown>[] = [];
	const env = withSearchSync(raw, { waitUntil: (p: Promise<unknown>) => void pending.push(p) });
	const settle = async () => void (await Promise.all(pending.splice(0)));

	const admin = new Hono();
	admin.route('/internal/admin', adminRouter);
	const call = async (method: string, path: string, body?: unknown) => {
		const bytes = body instanceof Uint8Array;
		const res = await admin.request(`/internal/admin${path}`, {
			method,
			headers: { 'X-Admin-Actor': ADMIN, ...(bytes ? {} : { 'Content-Type': 'application/json' }) },
			...(body === undefined ? {} : { body: bytes ? (body as BodyInit) : JSON.stringify(body) }),
		}, env);
		await settle();
		const text = await res.text();
		return { status: res.status, body: text ? JSON.parse(text) : null };
	};
	/** A heavy action, then its job run to the end. */
	const run = async (path: string, body: unknown) => {
		const queued = await call('POST', path, body);
		assert.ok(queued.status < 300, JSON.stringify(queued.body));
		for (const message of jobs.messages.splice(0)) {
			await deliverScheduledJobs({ messages: [{ body: message, attempts: 1, ack() {}, retry() {} }] }, env as never, ADMIN_JOB_HANDLERS);
			await settle();
		}
		const job = (await call('GET', `/jobs/${queued.body.result.job.id}`)).body.result;
		assert.equal(job.status, 'succeeded', JSON.stringify(job));
		return job.result;
	};

	const site = new Hono();
	site.use('*', async (c, next) => {
		c.set('userId' as never, (c.req.header('X-Test-User') ?? ADMIN) as never);
		c.set('auth' as never, { userId: c.req.header('X-Test-User') ?? ADMIN } as never);
		await next();
	});
	site.route('/api/videos/tus', createTusRouter());
	const tus = async (method: string, path: string, headers: Record<string, string>, body?: Uint8Array) => {
		const res = await site.request(`/api/videos/tus${path}`, { method, headers: { 'Tus-Resumable': '1.0.0', ...headers }, body: body as BodyInit | undefined }, env);
		await settle();
		return res;
	};
	const create = async (session: string) => {
		const res = await tus('POST', '', { 'Upload-Length': String(SIZE), 'Upload-Metadata': `tusSessionId ${btoa(session)}` });
		assert.equal(res.status, 201, await res.clone().text());
		return res.headers.get('Location')!.split('/').pop()!;
	};
	const patch = (id: string, offset: number, user = ADMIN) => tus('PATCH', `/${id}`, { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset), 'Content-Length': String(CHUNK), 'X-Test-User': user }, new Uint8Array(CHUNK).fill(1));

	const open = async (videoId?: string) => {
		const res = await call('POST', '/import/initiate', { title: 'Lesson 1', fileSize: SIZE, mimeType: 'video/mp4', channelId: 'ch1', fingerprint: FINGERPRINT, ...(videoId ? { videoId } : {}) });
		assert.equal(res.status, 200, JSON.stringify(res.body));
		return res.body.result as { videoId: string; tusSessionId: string; reused: boolean };
	};
	const sendRenditions = async (videoId: string) => {
		const staged = await call('POST', `/import/videos/${videoId}/renditions`, { rungs: ['360p'], files: RENDITIONS, encoder: 'h264_test' });
		assert.equal(staged.status, 201, JSON.stringify(staged.body));
		const stagingId = (staged.body.result ?? staged.body.data).stagingId as string;
		for (const f of RENDITIONS) {
			const put = await call('PUT', `/import/videos/${videoId}/renditions/${stagingId}/files/${f.path}`, new Uint8Array(f.bytes));
			assert.ok(put.status < 300, JSON.stringify(put.body));
		}
		const done = await call('POST', `/import/videos/${videoId}/renditions/${stagingId}/complete`);
		assert.equal(done.status, 200, JSON.stringify(done.body));
		return stagingId;
	};
	const video = (id: string) => raw.videos.read(id) as Record<string, any>;
	/** The end of an import: the file is stored and its first transcode has the staged renditions. */
	const assertImported = (videoId: string, stagingId: string, owner = CREATOR) => {
		const v = video(videoId);
		assert.deepEqual([v.uploadStatus, v.userId, v.isDeleted ?? false, v.abandoned], ['processing', owner, false, undefined]);
		const sent = raw.TRANSCODE_QUEUE.messages as TranscodeJobMessage[];
		assert.equal(sent.length, 1);
		assert.equal(sent[0]!.videoId, videoId);
		assert.ok(JSON.stringify(sent[0]!.prebuilt).includes(stagingId), 'the transcode uses the renditions');
	};
	/** A new isolate long after: neither the memory cache nor KV knows the session, only the record does. */
	const forgetSessions = () => {
		clearTusSessionCache();
		kv.clear();
	};
	return { raw, env, settle, call, run, open, create, patch, sendRenditions, video, assertImported, forgetSessions };
}

const MOVES = [
	{ name: 'a creator invite (new owner only)', body: { newOwnerId: CREATOR } },
	{ name: 'an owner change that keeps the previous owner as admin', body: { newOwnerId: CREATOR, keepPreviousOwnerAsAdmin: true } },
];
const CHANNELS = [
	{ name: "the importing admin's own channel", owner: ADMIN },
	{ name: "another person's channel", owner: OWNER },
];

for (const move of MOVES) {
	for (const from of CHANNELS) {
		describe(`${move.name}, from ${from.name}`, () => {
			it('open, move, send the renditions, send the file, complete', async () => {
				const t = await importing(from.owner);
				const { videoId, tusSessionId } = await t.open();
				assert.equal(t.video(videoId).tusUpload, undefined, 'no byte and no upload yet');
				const result = await t.run('/channels/ch1/transfer', move.body);
				assert.equal(result.uploadsStopped, 0);
				assert.deepEqual([t.video(videoId).userId, t.video(videoId).uploadedBy, t.video(videoId).isDeleted ?? false], [CREATOR, ADMIN, false]);

				const stagingId = await t.sendRenditions(videoId);
				const upload = await t.create(tusSessionId);
				assert.equal((await t.patch(upload, 0)).status, 204);
				assert.equal((await t.patch(upload, CHUNK, CREATOR)).status, 403, "the new owner does not take over the admin's upload");
				assert.equal((await t.patch(upload, CHUNK)).status, 204);
				t.assertImported(videoId, stagingId);
			});

			it('moved between two chunks, with the session gone from KV: the admin goes on', async () => {
				const t = await importing(from.owner);
				const { videoId, tusSessionId } = await t.open();
				const stagingId = await t.sendRenditions(videoId);
				const upload = await t.create(tusSessionId);
				assert.equal((await t.patch(upload, 0)).status, 204);
				await t.run('/channels/ch1/transfer', move.body);
				t.forgetSessions();
				assert.equal((await t.patch(upload, CHUNK, CREATOR)).status, 403);
				assert.equal((await t.patch(upload, CHUNK)).status, 204);
				t.assertImported(videoId, stagingId);
			});

			it('opened again after the move, the same video goes on', async () => {
				const t = await importing(from.owner);
				const { videoId } = await t.open();
				await t.run('/channels/ch1/transfer', move.body);
				const again = await t.open(videoId);
				assert.deepEqual([again.videoId, again.reused], [videoId, true]);
				const stagingId = await t.sendRenditions(videoId);
				const upload = await t.create(again.tusSessionId);
				for (const offset of [0, CHUNK]) assert.equal((await t.patch(upload, offset)).status, 204);
				t.assertImported(videoId, stagingId);
			});
		});
	}
}

describe('an import that an earlier version stopped', () => {
	it('answers 404 for its video, and opening it again makes a new video of the new owner that completes', async () => {
		const t = await importing(ADMIN);
		const { videoId } = await t.open();
		await t.run('/channels/ch1/transfer', { newOwnerId: CREATOR });
		// What the move left before this fix; the claim of the file still names this video
		const dead = t.video(videoId);
		await t.raw.videos.put(videoId, JSON.stringify({ ...dead, uploadedBy: undefined, isDeleted: true, uploadStatus: 'failed', abandoned: { at: '2026-01-01T00:00:00.000Z', by: ADMIN, reason: 'channel_moved' } }));
		const staged = await t.call('POST', `/import/videos/${videoId}/renditions`, { rungs: ['360p'], files: RENDITIONS });
		assert.equal(staged.status, 404);
		assert.equal(staged.body.code, 'video_not_found');

		const again = await t.open(videoId);
		assert.notEqual(again.videoId, videoId);
		assert.equal(again.reused, false);
		assert.deepEqual([t.video(again.videoId).userId, t.video(again.videoId).uploadedBy], [CREATOR, ADMIN]);
		const stagingId = await t.sendRenditions(again.videoId);
		const upload = await t.create(again.tusSessionId);
		for (const offset of [0, CHUNK]) assert.equal((await t.patch(upload, offset)).status, 204);
		t.assertImported(again.videoId, stagingId);
		assert.equal((await t.open(again.videoId).catch((e: Error) => e.message)).toString().includes('already_imported'), true);
	});

	it('also when the record itself is gone', async () => {
		const t = await importing(OWNER);
		const { videoId } = await t.open();
		t.raw.videos.store.delete(videoId);
		const again = await t.open(videoId);
		assert.notEqual(again.videoId, videoId);
		assert.ok(t.video(again.videoId));
	});
});

describe('a file whose finished video was deleted', () => {
	const finished = async () => {
		const t = await importing(OWNER);
		const { videoId, tusSessionId } = await t.open();
		const upload = await t.create(tusSessionId);
		for (const offset of [0, CHUNK]) assert.equal((await t.patch(upload, offset)).status, 204);
		assert.equal(t.video(videoId).uploadStatus, 'processing');
		return { t, videoId };
	};
	const initiate = (t: Awaited<ReturnType<typeof importing>>, videoId: string) =>
		t.call('POST', '/import/initiate', { title: 'Lesson 1', fileSize: SIZE, mimeType: 'video/mp4', channelId: 'ch1', fingerprint: FINGERPRINT, videoId });

	it('becomes a new video while the deleted one can still be restored, and restoring it leaves both', async () => {
		const { t, videoId } = await finished();
		const refused = await initiate(t, videoId);
		assert.deepEqual([refused.status, refused.body.code], [409, 'already_imported']);
		await softDeleteVideo(t.env as never, videoId, OWNER);
		await t.settle();
		const again = await t.open(videoId);
		assert.notEqual(again.videoId, videoId);
		assert.equal(again.reused, false);
		assert.equal(t.video(videoId).isDeleted, true);
		const upload = await t.create(again.tusSessionId);
		for (const offset of [0, CHUNK]) assert.equal((await t.patch(upload, offset)).status, 204);
		await restoreDeletedVideo(t.env as never, { ...t.video(videoId), id: videoId }, OWNER);
		await t.settle();
		assert.deepEqual([videoId, again.videoId].map((id) => [t.video(id).isDeleted ?? false, t.video(id).uploadStatus]), [[false, 'processing'], [false, 'processing']]);
		// The new video is protected in its turn
		assert.equal((await initiate(t, again.videoId)).body.code, 'already_imported');
	});

	it('also once it was erased for good', async () => {
		const { t, videoId } = await finished();
		t.raw.videos.store.delete(videoId);
		assert.notEqual((await t.open(videoId)).videoId, videoId);
	});
});

describe('one video moved to another channel', () => {
	it('an import that has not sent a byte keeps its importer and completes', async () => {
		const t = await importing(ADMIN);
		const { videoId, tusSessionId } = await t.open();
		await t.run(`/videos/${videoId}/move`, { channelId: 'ch2' });
		assert.deepEqual([t.video(videoId).channelId, t.video(videoId).userId, t.video(videoId).uploadedBy], ['ch2', CREATOR, ADMIN]);
		const stagingId = await t.sendRenditions(videoId);
		const upload = await t.create(tusSessionId);
		assert.equal((await t.patch(upload, 0)).status, 204);
		t.forgetSessions();
		assert.equal((await t.patch(upload, CHUNK)).status, 204);
		t.assertImported(videoId, stagingId);
	});
});
