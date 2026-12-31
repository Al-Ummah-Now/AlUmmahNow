/**
 * Single and bulk uploads behave the same (2026-11-10: bulk uploads showed up
 * at once without thumbnails, single uploads did not; the home page listed a
 * processing upload the channel page hid; an anonymous visitor saw
 * uploading/processing videos on a channel's Videos tab).
 *
 * - Both initiate endpoints write the same record (lib/upload/uploadRecord.ts):
 *   no thumbnail URL until Bunny's exists.
 * - One listing rule (lib/visibility.ts): before ready only the owner sees the
 *   video; at ready everyone does, in every list.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UploadInitiateEndpoint } from '../src/endpoints/video/uploadInitiate';
import { UploadBatchInitiateEndpoint } from '../src/endpoints/video/uploadBatchInitiate';
import { VideosList } from '../src/endpoints/video/videoList';
import { ChannelVideosList } from '../src/endpoints/channel/channelVideosList';
import { ChannelShortsList } from '../src/endpoints/channel/channelShortsList';
import { createUploadRecord } from '../src/lib/upload/uploadRecord';
import { isVideoListedFor, isVideoPubliclyVisible } from '../src/lib/visibility';
import { isDiscoverable } from '../src/lib/discovery';
import { publicVideoFields, uploaderFields } from '../src/lib/transformations';
import { VideoSearch } from '../src/endpoints/video/videoSearch';
import { VideoFetch } from '../src/endpoints/video/videoFetch';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';

const HOST = 'vz-215a1ffd-a5a.b-cdn.net';
const OWNER = 'owner';
const CHANNEL = 'owner-ch';

class MemoryKV {
	store = new Map<string, string>();
	async get(key: string, type?: string) {
		const v = this.store.get(key);
		return v === undefined ? null : type === 'json' ? JSON.parse(v) : v;
	}
	async put(key: string, value: string) {
		this.store.set(key, value);
	}
	async delete(key: string) {
		this.store.delete(key);
	}
}

let guid = 0;
const realFetch = globalThis.fetch;
beforeEach(() => {
	guid = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? 'GET';
		if (/\/collections/.test(url)) return Response.json(method === 'POST' ? { guid: 'coll-1' } : { items: [], totalItems: 0 });
		if (/\/library\/\d+\/videos$/.test(url) && method === 'POST') {
			guid++;
			return Response.json({ guid: `00000000-0000-4000-8000-00000000000${guid}`, videoLibraryId: 400189 });
		}
		return new Response('not mocked', { status: 500 });
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

function env() {
	return {
		videos: new MemoryBucket(),
		channels: new MemoryBucket({ [CHANNEL]: { id: CHANNEL, userId: OWNER, name: 'Owner channel' } }),
		profiles: new MemoryBucket(),
		'upload-defaults': new MemoryBucket(),
		global_settings: new MemoryBucket(),
		queue: new MemoryQueue(),
		TUS_SESSIONS: new MemoryKV(),
		'bunny-stream-key': 'key',
		bunny_stream_library_id: '400189',
		bunny_hostname: HOST,
		image_storage_key: 'img',
		ZONE: 'zone',
	} as any;
}

/** The parts of a record that differ by nature: id and time */
function comparable(record: Record<string, unknown>) {
	const { id: _id, dateCreated: _c, dateModified: _m, playUrl, title: _t, media, ...rest } = record;
	// Provider refs differ per video; which providers hold it and their state must not
	const providers = Object.fromEntries(Object.entries((media as { providers: Record<string, { status: string; libraryId?: number }> }).providers).map(([p, r]) => [p, { status: r.status, libraryId: r.libraryId }]));
	return { ...rest, providers, playUrlHost: new URL(String(playUrl)).host };
}

describe('single and bulk initiate write the same record', () => {
	it('same fields and values; no thumbnail URL before Bunny has one', async () => {
		const e = env();
		const auth = { userId: OWNER };
		const single = buildApp((r) => r.post('/api/videos/upload/initiate', UploadInitiateEndpoint), auth);
		const batch = buildApp((r) => r.post('/api/videos/upload/batch/initiate', UploadBatchInitiateEndpoint), auth);
		const body = { fileSize: 123201, mimeType: 'video/mp4', isPublic: true, tags: 'a, b' };

		const s = await single.request('/api/videos/upload/initiate', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', channelId: CHANNEL },
			body: JSON.stringify({ title: 'Single', ...body }),
		}, e);
		assert.equal(s.status, 200, await s.clone().text());
		const b = await batch.request('/api/videos/upload/batch/initiate', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', channelId: CHANNEL },
			body: JSON.stringify({ videos: [{ title: 'Bulk', ...body }] }),
		}, e);
		assert.equal(b.status, 200, await b.clone().text());

		const records = [...e.videos.store.values()].map((v: string) => JSON.parse(v));
		assert.equal(records.length, 2);
		const [one, two] = records.map(comparable);
		assert.deepEqual(one, two);
		for (const r of records) {
			assert.equal(r.uploadStatus, 'uploading');
			assert.equal(r.thumbnailUrl, undefined, 'no thumbnail URL until Bunny made one');
			assert.equal(r.thumbnailType, 'auto');
			assert.equal(new URL(r.playUrl).host, HOST);
			assert.deepEqual(r.tags, ['a', 'b']);
		}
	});

	it('bulk initiate stores the values set for all files (titles per language, language, comments, file name)', async () => {
		const e = env();
		const batch = buildApp((r) => r.post('/api/videos/upload/batch/initiate', UploadBatchInitiateEndpoint), { userId: OWNER });
		const b = await batch.request('/api/videos/upload/batch/initiate', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', channelId: CHANNEL },
			body: JSON.stringify({ videos: [{
				title: 'Lesson 01', fileSize: 10, mimeType: 'video/mp4', isPublic: false,
				titleLocalized: { en: 'Lesson 01', ar: 'درس ٠١' }, descriptionLocalized: { en: 'About', ar: '' },
				language: 'ar', commentSettings: 'held', fileName: 'lesson-1.mp4',
				fingerprint: { name: 'lesson-1.mp4', size: 10, lastModified: 1762700000000, hash: 'e'.repeat(64) },
			}] }),
		}, e);
		assert.equal(b.status, 200, await b.clone().text());
		const [record] = [...e.videos.store.values()].map((v: string) => JSON.parse(v));
		assert.deepEqual(record.titleLocalized, { en: 'Lesson 01', ar: 'درس ٠١' });
		assert.deepEqual(record.descriptionLocalized, { en: 'About' }, 'an empty language is left out');
		assert.equal(record.language, 'ar');
		assert.equal(record.commentSettings, 'held');
		assert.equal(record.originalFilename, 'lesson-1.mp4');
		assert.deepEqual(record.sourceFile, { name: 'lesson-1.mp4', size: 10, edgeHash: 'e'.repeat(64) });
		assert.equal(record.isPublic, false);
	});

	it('a thumbnail stored with a single upload is kept (custom)', () => {
		const r = createUploadRecord({
			videoId: 'v', title: 't', userId: OWNER, channelId: CHANNEL, bunnyHostname: HOST,
			customThumbnail: { url: 'https://images.example/v.jpg', type: 'custom', sizes: { hd: 'x' } },
		});
		assert.equal(r.thumbnailUrl, 'https://images.example/v.jpg');
		assert.equal(r.thumbnailType, 'custom');
	});
});

describe('one listing rule', () => {
	const processing = videoFixture({ id: 'p1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'processing', duration: 54, width: 1080, height: 1920, thumbnailUrl: `https://${HOST}/p1/thumbnail.jpg`, thumbnailType: 'auto' });
	const uploading = videoFixture({ id: 'u1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'uploading', thumbnailUrl: `https://${HOST}/u1/thumbnail.jpg`, thumbnailType: 'auto' });
	const ready = videoFixture({ id: 'r1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'ready', duration: 300 });
	const legacy = videoFixture({ id: 'l1', userId: OWNER, channelId: CHANNEL, duration: 300 });

	it('helpers: visitors see public ready videos; the owner also sees their own not-ready ones', () => {
		for (const v of [processing, uploading]) {
			assert.equal(isVideoPubliclyVisible(v), false);
			assert.equal(isVideoListedFor(v, false), false);
			assert.equal(isVideoListedFor(v, true), true);
			assert.equal(isDiscoverable(v), false);
		}
		for (const v of [ready, legacy]) {
			assert.equal(isVideoPubliclyVisible(v), true);
			assert.equal(isDiscoverable(v), true);
		}
		assert.equal(isVideoPubliclyVisible({ ...ready, scheduledPublishStatus: 'scheduled' }), false);
		assert.equal(isVideoListedFor({ ...ready, isDeleted: true }, true), false);
	});

	it('views never carry a thumbnail URL that 404s, nor processing internals', () => {
		const view = publicVideoFields({ ...processing, processingCheck: { loopId: 'x' }, processingIssue: { kind: 'stalled', reason: 'raw', at: 'now' } });
		assert.equal(view.thumbnailUrl, undefined);
		assert.equal((view as any).processingCheck, undefined);
		assert.equal((view as any).processingIssue, undefined);
		assert.equal(view.processingIssueKind, 'stalled');
		assert.equal(publicVideoFields({ ...ready, thumbnailUrl: 'https://x/r1/thumbnail.jpg' }).thumbnailUrl, 'https://x/r1/thumbnail.jpg');
		assert.equal(publicVideoFields({ ...ready, thumbnailUrl: 'https://x/t.jpg', thumbnailPending: true }).thumbnailUrl, undefined);
	});

	it('views never carry the upload\'s accounting: refund, refusal, admin import, uncharged (#2436 N1)', () => {
		const view = publicVideoFields({ ...processing, uploadRefundedAt: 'x', tooLongRefusedAt: 'y', adminImport: true, uploadUncharged: true } as never) as Record<string, unknown>;
		for (const field of ['uploadRefundedAt', 'tooLongRefusedAt', 'adminImport', 'uploadUncharged']) assert.equal(field in view, false, field);
		assert.equal(view.id, processing.id);
	});

	async function ids(app: any, path: string, e: any) {
		const body = (await (await app.request(path, {}, e)).json()) as any;
		return (body.data ?? []).map((v: any) => v.id).sort();
	}

	for (const [label, list, path] of [
		['latest (GET /api/videos)', VideosList, '/api/videos?limit=50'],
		['channel videos', ChannelVideosList, `/api/channels/${CHANNEL}/videos?limit=50`],
	] as const) {
		it(`${label}: visitor sees only ready videos, owner sees their processing ones too; at ready both see it`, async () => {
			const e = env();
			for (const v of [processing, uploading, ready, legacy]) await e.videos.put(v.id, JSON.stringify(v));
			const route = list === VideosList ? '/api/videos' : '/api/channels/:id/videos';
			const visitor = buildApp((r) => r.get(route, list), null);
			const owner = buildApp((r) => r.get(route, list), { userId: OWNER });

			assert.deepEqual(await ids(visitor, path, e), ['l1', 'r1']);
			const ownerIds = await ids(owner, path, e);
			assert.ok(ownerIds.includes('u1') && ownerIds.includes('r1'), `owner sees not-ready videos: ${ownerIds}`);

			// At ready (the check loop): visible to both, with its thumbnail
			await e.videos.put('u1', JSON.stringify({ ...uploading, uploadStatus: 'ready', duration: 300 }));
			assert.ok((await ids(visitor, path, e)).includes('u1'));
		});
	}

	it('channel shorts: a processing short is the owner\'s only until ready', async () => {
		const e = env();
		await e.videos.put('p1', JSON.stringify(processing));
		const visitor = buildApp((r) => r.get('/api/channels/:id/shorts', ChannelShortsList), null);
		const owner = buildApp((r) => r.get('/api/channels/:id/shorts', ChannelShortsList), { userId: OWNER });
		assert.deepEqual(await ids(visitor, `/api/channels/${CHANNEL}/shorts`, e), []);
		assert.deepEqual(await ids(owner, `/api/channels/${CHANNEL}/shorts`, e), ['p1']);
		await e.videos.put('p1', JSON.stringify({ ...processing, uploadStatus: 'ready' }));
		assert.deepEqual(await ids(visitor, `/api/channels/${CHANNEL}/shorts`, e), ['p1']);
	});
});

/**
 * #612 regression: lists dropped processingIssue for everyone, so the owner's
 * dashboard showed Re-upload without the reason. The reason goes to the owner
 * and channel members who may upload; visitors get only processingIssueKind.
 */
describe('upload failure reason: owner and uploaders only', () => {
	const REASON = 'Bunny could not encode this file (unsupported codec)';
	const EDITOR = 'editor-user';
	const MODERATOR = 'moderator-user';
	// Failed upload: only the owner (and uploaders) list it
	const failed = videoFixture({ id: 'f1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', reason: REASON, at: '2026-11-10T05:00:00.000Z' }, processingCheck: { loopId: 'x' } });
	// Public and ready, but flagged: visitors list it too, never with the reason
	const flaggedReady = videoFixture({ id: 'g1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'ready', duration: 300, processingIssue: { kind: 'stalled', reason: 'raw check-loop text', at: '2026-11-10T05:00:00.000Z' } });
	const channel = { id: CHANNEL, userId: OWNER, members: [
		{ userId: EDITOR, role: 'editor', addedBy: OWNER, addedAt: '2026-11-01T00:00:00.000Z' },
		{ userId: MODERATOR, role: 'moderator', addedBy: OWNER, addedAt: '2026-11-01T00:00:00.000Z' },
	] };

	it('helper: owner and members who may upload get the reason; moderators and visitors do not', () => {
		assert.deepEqual(uploaderFields(failed as any, channel, OWNER), { processingIssue: { kind: 'needs_reupload', reason: REASON, at: '2026-11-10T05:00:00.000Z' } });
		assert.equal(uploaderFields(failed as any, channel, EDITOR).processingIssue?.reason, REASON);
		assert.deepEqual(uploaderFields(failed as any, channel, MODERATOR), {});
		assert.deepEqual(uploaderFields(failed as any, channel, 'someone-else'), {});
		assert.deepEqual(uploaderFields(failed as any, channel, null), {});
		assert.deepEqual(uploaderFields(videoFixture({ userId: OWNER }) as any, channel, OWNER), {});
	});

	function envWith() {
		const e = env();
		e.channels = new MemoryBucket({ [CHANNEL]: channel });
		return e;
	}

	async function byId(app: any, path: string, e: any) {
		const res = await app.request(path, {}, e);
		assert.equal(res.status, 200, path);
		const body = (await res.json()) as any;
		return new Map<string, any>((body.data ?? []).map((v: any) => [v.id, v]));
	}

	for (const [label, list, route, path] of [
		['owner dashboard (GET /api/videos/search?isOwner)', VideoSearch, '/api/videos/search', `/api/videos/search?isOwner=true&channelIds=${CHANNEL}&limit=50`],
		['channel videos', ChannelVideosList, '/api/channels/:id/videos', `/api/channels/${CHANNEL}/videos?limit=50`],
		['latest (GET /api/videos)', VideosList, '/api/videos', '/api/videos?limit=50'],
	] as const) {
		it(`${label}: the owner's list carries the reason`, async () => {
			const e = envWith();
			for (const v of [failed, flaggedReady]) await e.videos.put(v.id, JSON.stringify(v));
			const owner = buildApp((r) => r.get(route, list), { userId: OWNER });
			const mine = await byId(owner, path, e);
			assert.deepEqual(mine.get('f1')?.processingIssue, { kind: 'needs_reupload', reason: REASON, at: '2026-11-10T05:00:00.000Z' });
			assert.equal(mine.get('f1')?.processingIssueKind, 'needs_reupload');
			assert.equal(mine.get('f1')?.processingCheck, undefined);
			assert.equal(mine.get('g1')?.processingIssue?.reason, 'raw check-loop text');
		});
	}

	for (const [label, list, route, path] of [
		['channel videos', ChannelVideosList, '/api/channels/:id/videos', `/api/channels/${CHANNEL}/videos?limit=50`],
		['latest (GET /api/videos)', VideosList, '/api/videos', '/api/videos?limit=50'],
		['search', VideoSearch, '/api/videos/search', `/api/videos/search?channelIds=${CHANNEL}&limit=50`],
	] as const) {
		it(`${label}: a visitor's list never carries the reason`, async () => {
			const e = envWith();
			for (const v of [failed, flaggedReady]) await e.videos.put(v.id, JSON.stringify(v));
			for (const auth of [null, { userId: 'someone-else' }, { userId: MODERATOR }]) {
				const viewer = buildApp((r) => r.get(route, list), auth);
				const seen = await byId(viewer, path, e);
				const g1 = seen.get('g1');
				assert.ok(g1, `${label} lists the public ready video to ${auth?.userId ?? 'anonymous'}`);
				assert.equal(g1.processingIssue, undefined);
				assert.equal(g1.processingIssueKind, 'stalled');
				assert.ok(!JSON.stringify([...seen.values()]).includes('raw check-loop text'));
				assert.ok(!JSON.stringify([...seen.values()]).includes(REASON));
			}
		});
	}

	it('Studio-only fields go to the people who may upload to the channel, and to nobody else', async () => {
		const NAMES = ['a file name.mp4', 'e'.repeat(64), 'a'.repeat(64)];
		const video = videoFixture({ id: 'n1', userId: OWNER, channelId: CHANNEL, uploadStatus: 'ready', duration: 300, isPublic: true, originalFilename: NAMES[0], sourceFile: { name: NAMES[0], size: 10, edgeHash: NAMES[1] }, sourceSha256: NAMES[2] } as never);
		assert.ok(NAMES.every((name) => !JSON.stringify(publicVideoFields(video as never)).includes(name)));
		for (const [Route, route, path] of [
			[VideoFetch, '/api/videos/:id', '/api/videos/n1'],
			[ChannelVideosList, '/api/channels/:id/videos', `/api/channels/${CHANNEL}/videos?limit=50`],
			[VideosList, '/api/videos', '/api/videos?limit=50'],
			[VideoSearch, '/api/videos/search', `/api/videos/search?channelIds=${CHANNEL}&limit=50`],
		] as const) {
			for (const [auth, sees] of [[null, false], [{ userId: 'someone-else' }, false], [{ userId: MODERATOR }, false], [{ userId: OWNER }, true], [{ userId: EDITOR }, true]] as const) {
				const e = envWith();
				await e.videos.put('n1', JSON.stringify(video));
				const res = await buildApp((r) => r.get(route, Route as never), auth).request(path, {}, e);
				const text = await res.text();
				assert.ok(res.status === 200 && text.includes('"n1"'), path);
				assert.equal(text.includes(`"originalFilename":"${NAMES[0]}"`), sees, `${path} as ${auth?.userId ?? 'nobody'}`);
				assert.ok(!text.includes(NAMES[1]) && !text.includes(NAMES[2]) && !text.includes('sourceFile'), `${path}: hashes stay on the server`);
			}
		}
	});

	it('single video (GET /api/videos/:id): owner and uploaders get processingIssue.code audio_only; non-owners do not', async () => {
		const e = envWith();
		const audioOnlyFailed = videoFixture({
			id: 'a1',
			userId: OWNER,
			channelId: CHANNEL,
			uploadStatus: 'failed',
			processingIssue: { kind: 'encode_failed', code: 'audio_only', at: '2026-12-01T00:00:00.000Z' },
		});
		const audioOnlyFlaggedReady = videoFixture({
			id: 'a2',
			userId: OWNER,
			channelId: CHANNEL,
			uploadStatus: 'ready',
			duration: 120,
			processingIssue: { kind: 'encode_failed', code: 'audio_only', reason: REASON, at: '2026-12-01T00:00:00.000Z' },
		});
		await e.videos.put('a1', JSON.stringify(audioOnlyFailed));
		await e.videos.put('a2', JSON.stringify(audioOnlyFlaggedReady));

		for (const caller of [{ userId: OWNER }, { userId: EDITOR }]) {
			const app = buildApp((r) => r.get('/api/videos/:id', VideoFetch), caller);
			const res = await app.request('/api/videos/a1', {}, e);
			assert.equal(res.status, 200);
			const body = (await res.json()) as any;
			assert.equal(body.processingIssueKind, 'encode_failed');
			assert.equal(body.processingIssue?.code, 'audio_only');
		}

		for (const caller of [null, { userId: 'someone-else' }, { userId: MODERATOR }]) {
			const viewer = buildApp((r) => r.get('/api/videos/:id', VideoFetch), caller);
			const res = await viewer.request('/api/videos/a2', {}, e);
			assert.equal(res.status, 200);
			const body = (await res.json()) as any;
			assert.equal(body.processingIssueKind, 'encode_failed');
			assert.equal(body.processingIssue, undefined);
		}
	});
});
