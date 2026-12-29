/**
 * Uploads that cannot finish are flagged, never dropped (owner rule: errors
 * flag admin for action):
 * - the browser reports a give-up -> `failed` + processingIssue needs_reupload
 *   + one VideoUploadFailed message (uploader notification; the flag is what
 *   the processing-health view lists);
 * - the hourly sweep completes uploads whose bytes are all at Bunny and flags
 *   the ones that lost their bytes; one that only waits is left alone;
 * - re-uploading the same video (uploadResume) reopens it; completing clears it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { originalPartKey } from '@al-ummah/shared-types';
import { UploadFailedEndpoint } from '../src/endpoints/video/uploadFailed';
import { UploadResumeEndpoint } from '../src/endpoints/video/uploadResume';
import { MessageType } from '../src/lib/queue';
import { uploaderProcessingIssue } from '../src/lib/transformations';
import { NEVER_STARTED_AFTER_MS, markUploadComplete, sweepStalledUploads } from '../src/lib/uploads/lifecycle';
import { MemoryBucket, MemoryQueue, buildApp, videoFixture } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const NOW = new Date('2026-11-10T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600 * 1000).toISOString();

function env(videos: Record<string, unknown>, ids: string[] = Object.keys(videos)) {
	const kv = new Map<string, string>();
	return {
		videos: new MemoryBucket(videos),
		queue: new MemoryQueue(),
		TUS_SESSIONS: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v), delete: async (k: string) => void kv.delete(k) },
		SEARCH_DB: {
			prepare: (_sql: string) => ({ bind: (..._args: unknown[]) => ({ all: async () => ({ results: ids.map((id) => ({ id })) }) }) }),
		},
		'bunny-stream-key': 'k',
		bunny_stream_library_id: '123',
	};
}

const failedMessages = (e: ReturnType<typeof env>) => e.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadFailed);
const completedMessages = (e: ReturnType<typeof env>) => e.queue.messages.filter((m: any) => m.type === MessageType.VideoUploadCompleted);

function report(e: ReturnType<typeof env>, userId = 'alice') {
	const app = buildApp((r) => r.post('/api/videos/upload/failed/:videoId', UploadFailedEndpoint), { userId });
	return (videoId: string, reason?: string) =>
		app.request(`/api/videos/upload/failed/${videoId}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(reason ? { reason } : {}),
		}, e);
}

describe('the browser reports an upload it cannot finish', () => {
	it('the member who uploaded reports their failed upload on the owner\'s video; other members cannot', async () => {
		const e = {
			...env({ vid: videoFixture({ id: 'vid', userId: 'owner', uploadedBy: 'ed', channelId: 'team', title: 'Talk', uploadStatus: 'uploading' }) }),
			channels: new MemoryBucket({ team: { id: 'team', userId: 'owner', name: 'Team', members: [
				{ userId: 'ed', role: 'editor', addedBy: 'owner', addedAt: '2026-11-01T00:00:00.000Z' },
				{ userId: 'mod', role: 'moderator', addedBy: 'owner', addedAt: '2026-11-01T00:00:00.000Z' },
				{ userId: 'ed2', role: 'editor', addedBy: 'owner', addedAt: '2026-11-01T00:00:00.000Z' },
				{ userId: 'adm', role: 'admin', addedBy: 'owner', addedAt: '2026-11-01T00:00:00.000Z' },
			] } }),
		};
		assert.equal((await report(e as never, 'mod')('vid')).status, 403);
		// Only the uploader reports it: another editor or a channel admin cannot flag someone else's upload
		assert.equal((await report(e as never, 'ed2')('vid')).status, 403);
		assert.equal((await report(e as never, 'adm')('vid')).status, 403);
		assert.equal((await report(e as never, 'stranger')('vid')).status, 403);
		assert.equal(e.videos.read('vid').uploadStatus, 'uploading');
		assert.equal((await report(e as never, 'ed')('vid')).status, 200);
		assert.equal(e.videos.read('vid').processingIssue.kind, 'needs_reupload');
		assert.equal(e.videos.read('vid').userId, 'owner');
	});

	it('flags it needs_reupload once, notifies through the queue, and is idempotent', async () => {
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', channelId: 'ch', title: 'Talk', uploadStatus: 'uploading' }) });
		const res = await report(e)('vid', 'Upload service said the upload is gone');
		assert.equal(res.status, 200);
		const v = e.videos.read('vid');
		assert.equal(v.uploadStatus, 'failed');
		assert.equal(v.processingIssue.kind, 'needs_reupload');
		assert.equal(v.processingIssue.reason, 'Upload service said the upload is gone');
		const msgs = failedMessages(e);
		assert.equal(msgs.length, 1);
		assert.deepEqual(
			{ videoId: msgs[0].payload.videoId, userId: msgs[0].payload.userId, kind: msgs[0].payload.kind, source: msgs[0].payload.source },
			{ videoId: 'vid', userId: 'alice', kind: 'needs_reupload', source: 'client' },
		);
		assert.equal(msgs[0].payload.attempt, `issue:${v.processingIssue.at}`, 'keyed to this failure');
		const again = await report(e)('vid');
		assert.equal(((await again.json()) as any).result.status, 'already-flagged');
		assert.equal(failedMessages(e).length, 1, 'announced once');
	});

	it('says whether the same file can go on: only when its first bytes are in our own storage', async () => {
		const tusUpload = { sessionId: 'k', bunnyUploadUrl: '', target: 'r2', fileSize: 100, createdAt: NOW.toISOString() };
		const part = (offset: number, uploadKey = 'k') => [{ key: originalPartKey('vid', uploadKey, offset), size: 40 }];
		for (const [name, stored, upload, expected] of [
			['part of it is here', part(0), tusUpload, true],
			['also while Bunny takes it: our copy goes on when Bunny lost it', part(0), { ...tusUpload, target: 'bunny', bunnyUploadUrl: 'https://bunny.test/u' }, true],
			['nothing is here', [], tusUpload, undefined],
			['its start is missing', part(40), tusUpload, undefined],
			['only an earlier upload is here', part(0, 'old'), tusUpload, undefined],
			['no upload is open', part(0), undefined, undefined],
			['our storage cannot say', null, tusUpload, undefined],
		] as const) {
			const MEDIA_ORIGINALS = { list: async ({ prefix }: { prefix: string }) => ({ truncated: false, objects: (stored ?? []).filter((o) => o.key.startsWith(prefix)) }) };
			const e = {
				...env({ vid: videoFixture({ id: 'vid', userId: 'alice', channelId: 'alice', uploadStatus: 'uploading', ...(upload ? { tusUpload: upload } : {}) } as never) }),
				...(stored ? { MEDIA_ORIGINALS } : {}),
			};
			assert.equal((await report(e as never)('vid', 'The line broke')).status, 200, name);
			const { processingIssue } = e.videos.read('vid');
			assert.deepEqual([processingIssue.kind, processingIssue.canContinue], ['needs_reupload', expected], name);
			const seen = uploaderProcessingIssue(e.videos.read('vid'), { id: 'alice', userId: 'alice' } as never, 'alice').processingIssue;
			assert.equal(seen?.canContinue, expected, `${name}: its creator`);
		}
	});

	it('refuses another user\'s video, a finished one and a missing one', async () => {
		const e = env({
			vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading' }),
			done: videoFixture({ id: 'done', userId: 'alice', uploadStatus: 'processing' }),
		});
		assert.equal((await report(e, 'mallory')('vid')).status, 403);
		assert.equal((await report(e)('done')).status, 409);
		assert.equal((await report(e)('nope')).status, 404);
		assert.equal(failedMessages(e).length, 0);
	});
});

describe('re-uploading a flagged video', () => {
	it('uploadResume leaves an import whose bytes were not the file to its import', async () => {
		const flagged = videoFixture({ id: 'vid', userId: 'alice', channelId: 'ch', uploadStatus: 'failed', sourceSha256: 'a'.repeat(64), processingIssue: { kind: 'needs_reupload', at: NOW.toISOString(), code: 'source_changed' } });
		const e = env({ vid: flagged });
		const app = buildApp((r) => r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint), { userId: 'alice' });
		const res = await app.request('/api/videos/upload/resume/vid', {}, e);
		assert.equal(res.status, 409);
		assert.equal(((await res.json()) as any).code, 'import_reupload');
		const v = e.videos.read('vid');
		assert.deepEqual([v.uploadStatus, v.processingIssue.code, v.sourceSha256], ['failed', 'source_changed', 'a'.repeat(64)]);
	});

	it('a video refused as longer than the plan allows (#1429) is not reopened or completed', async () => {
		const issue = { kind: 'encode_failed', reason: 'too long', at: NOW.toISOString(), code: 'too_long' };
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', channelId: 'ch', uploadStatus: 'failed', processingIssue: issue, processingAnnounced: 'failed' }) });
		const app = buildApp((r) => r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint), { userId: 'alice' });
		const res = await app.request('/api/videos/upload/resume/vid', {}, e);
		assert.equal(res.status, 413);
		const body = (await res.json()) as any;
		assert.deepEqual([body.code, body.problem], ['upload_too_large', 'video_too_long']);
		assert.equal(await markUploadComplete(e, { videoId: 'vid', userId: 'alice', fileSize: 10 }), false);
		const v = e.videos.read('vid');
		assert.deepEqual([v.uploadStatus, v.processingIssue, v.processingAnnounced], ['failed', issue, 'failed']);
		assert.equal(completedMessages(e).length, 0);
	});

	it('uploadResume reopens it (uploading, flag cleared) and completing keeps it clear', async () => {
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', channelId: 'ch', uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', at: NOW.toISOString() }, processingAnnounced: 'failed' }) });
		const app = buildApp((r) => r.get('/api/videos/upload/resume/:videoId', UploadResumeEndpoint), { userId: 'alice' });
		const res = await app.request('/api/videos/upload/resume/vid', {}, e);
		assert.equal(res.status, 200, await res.clone().text());
		let v = e.videos.read('vid');
		assert.equal(v.uploadStatus, 'uploading');
		assert.equal(v.processingIssue, undefined);
		assert.equal(v.processingAnnounced, undefined, 'the new upload gets its own ready/failed notification');

		v.processingIssue = { kind: 'needs_reupload', at: NOW.toISOString() };
		v.uploadStatus = 'failed';
		e.videos.store.set('vid', JSON.stringify(v));
		assert.equal(await markUploadComplete(e, { videoId: 'vid', userId: 'alice', fileSize: 10 }), true);
		v = e.videos.read('vid');
		assert.equal(v.uploadStatus, 'processing');
		assert.equal(v.processingIssue, undefined);
		assert.equal(completedMessages(e).length, 1);
		assert.equal(await markUploadComplete(e, { videoId: 'vid', userId: 'alice', fileSize: 10 }), false, 'once');
		assert.equal(completedMessages(e).length, 1);
	});
});

describe('hourly stalled-upload sweep', () => {
	const tus = (fileSize = 100) => ({ sessionId: 'k', bunnyUploadUrl: 'https://bunny.test/tusupload/b1', fileSize, createdAt: hoursAgo(30) });
	const bunny = (status: number, offset?: number) =>
		(async () => new Response(null, { status, headers: offset === undefined ? {} : { 'Upload-Offset': String(offset) } })) as unknown as typeof fetch;

	it('expires an upload that never started without flagging or notifying', async () => {
		const e = env({
			old: videoFixture({ id: 'old', userId: 'alice', uploadStatus: 'initiated', dateModified: new Date(NOW.getTime() - NEVER_STARTED_AFTER_MS - 1).toISOString() }),
			recent: videoFixture({ id: 'recent', userId: 'alice', uploadStatus: 'initiated', dateModified: hoursAgo(13 * 24) }),
		});
		const stats = await sweepStalledUploads(e, { now: NOW, fetchImpl: bunny(500) });
		assert.equal(stats.expired, 1);
		assert.equal(stats.flagged, 0);
		assert.equal(e.videos.read('old').uploadStatus, 'failed');
		assert.equal(e.videos.read('old').processingIssue, undefined);
		assert.ok(Date.parse(e.videos.read('old').dateModified) < NOW.getTime() - NEVER_STARTED_AFTER_MS, 'its age stays');
		assert.equal(e.videos.read('recent').uploadStatus, 'initiated');
		assert.equal(failedMessages(e).length, 0);
	});

	it('flags an upload whose bytes Bunny no longer has', async () => {
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading', tusUpload: tus() }) });
		await sweepStalledUploads(e, { now: NOW, fetchImpl: bunny(404) });
		assert.equal(e.videos.read('vid').uploadStatus, 'failed');
		assert.equal(failedMessages(e).length, 1);
	});

	it('completes an upload whose bytes are all at Bunny (the final step was lost)', async () => {
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading', tusUpload: tus(100) }) });
		const stats = await sweepStalledUploads(e, { now: NOW, fetchImpl: bunny(200, 100) });
		assert.equal(stats.completed, 1);
		assert.equal(e.videos.read('vid').uploadStatus, 'processing');
		assert.equal(completedMessages(e).length, 1);
		assert.equal(failedMessages(e).length, 0);
	});

	it('an upload that only waits is never failed, and its creator hears nothing', async () => {
		const e = env({ vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading', dateModified: hoursAgo(13 * 24), tusUpload: { ...tus(100), createdAt: hoursAgo(13 * 24) } }) });
		const before = e.videos.store.get('vid');
		for (const hours of [0, 1, 7, 23]) {
			const s = await sweepStalledUploads(e, { now: new Date(NOW.getTime() + hours * 3600 * 1000), fetchImpl: bunny(200, 40) });
			assert.deepEqual([s.waiting, s.flagged], [1, 0]);
		}
		assert.equal(e.videos.store.get('vid'), before);
		assert.equal(e.queue.messages.length, 0);
	});

	it('uploads that wait never keep others from their turn', async () => {
		const at = Date.parse(hoursAgo(3));
		const ids = ['a', 'b', 'c', 'd', 'e'];
		const db = new SqliteD1();
		for (const id of ids) await db.prepare("INSERT INTO content_ownership (kind, id, channel_id, upload_status, updated_at) VALUES ('video', ?, 'ch', ?, ?)").bind(id, id === 'b' ? 'initiated' : 'uploading', at).run();
		const e = {
			...env(Object.fromEntries(ids.map((id) => [id, videoFixture({ id, userId: 'alice', uploadStatus: 'uploading', tusUpload: { ...tus(100), bunnyUploadUrl: `https://bunny.test/tusupload/${id}` } })]))),
			SEARCH_DB: db, global_settings: new MemoryBucket(),
		};
		// Only the last one is all there
		const fetchImpl = (async (url: string) => new Response(null, { status: 200, headers: { 'Upload-Offset': url.endsWith('/e') ? '100' : '10' } })) as unknown as typeof fetch;
		const runs = [];
		for (let i = 0; i < 3; i++) runs.push((await sweepStalledUploads(e as never, { now: NOW, limit: 2, fetchImpl })).candidates);
		assert.deepEqual(runs, [2, 2, 1]);
		assert.equal(e.videos.read('e').uploadStatus, 'processing');
		assert.equal((await sweepStalledUploads(e as never, { now: NOW, limit: 2, fetchImpl })).waiting, 2, 'and then from the start again');
	});

	it('skips on Bunny trouble and for videos that finished meanwhile', async () => {
		const e = env({
			vid: videoFixture({ id: 'vid', userId: 'alice', uploadStatus: 'uploading', tusUpload: tus(), uploadWatch: { offset: 10, at: hoursAgo(48) } }),
			done: videoFixture({ id: 'done', userId: 'alice', uploadStatus: 'ready' }),
		});
		const s = await sweepStalledUploads(e, { now: NOW, fetchImpl: bunny(503) });
		assert.equal(s.flagged, 0);
		assert.equal(s.skipped, 2);
		const s2 = await sweepStalledUploads(e, { now: NOW, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch });
		assert.equal(s2.flagged, 0);
		assert.equal(failedMessages(e).length, 0);
	});
});
