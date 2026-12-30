import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { Hono, type Next } from 'hono';
import {
	applyStudioTimelineEdit, applyTitleEdit, originalPartKey, STUDIO_EXPORT_MAX_DURATION_MS, studioExportFailureKey, studioExportFileKey,
	studioExportHeartbeatKey, studioExportPrefix, studioExportReplacedKey, studioNewestExportKey, studioExportSpecKey, studioOriginalKey, studioEdlSchema,
	type StudioRenderJob, type StudioTitle, type VideoObject,
} from '@al-ummah/shared-types';
import {
	queueStudioExport, readStudioProject, resolveTimelineSource, saveStudioProject, standingExport, StudioProjectError, studioExportStatus,
} from '../src/lib/studio/projects';
import { StudioCaptionReviewDismiss, StudioExportGet, StudioOriginalPreview, StudioProjectGet, StudioPublicationCreate, StudioSourceGet } from '../src/endpoints/studio/projects';
import { assignTier, saveTier } from '../src/lib/creatorTiers';
import { publicationStatus, publishStudioDraft } from '../src/lib/studio/publish';
import { SqliteD1 } from './search-sqlite-d1';
import { UPLOAD_SESSION_OPERATION, uploadSessionLimitMiddleware } from '../src/middleware/upload-limits';
import { channelIdMiddleware } from '../src/middleware/auth';
import type { AppContext } from '../src/base';
import { buildApp } from './helpers';
import R2Repository from '../src/lib/r2Repo';
import { patchVideo } from '../src/lib/videoWrites';

class Bucket {
	private seq = 0;
	private values = new Map<string, { etag: string; body: string; uploaded: Date }>();
	head = (key: string) => this.get(key);
	async get(key: string) {
		const value = this.values.get(key);
		return value ? { ...value, size: Buffer.byteLength(value.body), json: async () => JSON.parse(value.body) } : null;
	}
	async put(key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
		const old = this.values.get(key);
		if (options?.onlyIf?.etagMatches && old?.etag !== options.onlyIf.etagMatches) return null;
		if (old && options?.onlyIf?.etagDoesNotMatch === '*') return null;
		const next = { etag: String(++this.seq), body, uploaded: new Date() };
		this.values.set(key, next);
		return next;
	}
	async delete(key: string) { this.values.delete(key); }
}

const video = { id: 'video-source', userId: 'owner', channelId: 'channel-id', title: 'Opening', duration: 10, width: 1280, height: 720 } as VideoObject;
const overlay: StudioTitle = {
	id: 'title-1', startMs: 500, durationMs: 2000, text: { en: 'Welcome', ar: 'أهلًا' },
	style: { fontFamily: 'Noto Sans Arabic', sizePt: 28, color: '#f7f1e8', position: 'lowerThird' },
};

test('saves and queues an immutable Core project revision; stale saves cannot overwrite it', async () => {
	const store = new Bucket();
	const bucket = store as unknown as R2Bucket;
	const base = await readStudioProject(bucket, video);
	const project = applyTitleEdit(base.project, { kind: 'addTitle', title: overlay });
	const saved = await saveStudioProject(bucket, bucket, video, base.revision, project);
	assert.equal((await readStudioProject(bucket, video)).revision, saved.revision);
	await assert.rejects(() => saveStudioProject(bucket, bucket, video, null, project), (error: unknown) =>
		error instanceof StudioProjectError && error.status === 409);
	const jobs: StudioRenderJob[] = [];
	const queue = { async send(job: StudioRenderJob) { jobs.push(job); } };
	await Promise.all([1, 2].map(() => queueStudioExport(bucket, bucket, queue, video, 'owner', saved.revision)));
	assert.equal(jobs.length, 1);
	assert.deepEqual(jobs[0], { kind: 'studio_export', videoId: video.id, exportId: saved.revision, runId: jobs[0].runId });
	assert.ok(jobs[0].runId);
	assert.deepEqual(await studioExportStatus(bucket, video.id, saved.revision), { exportId: saved.revision, status: 'queued' });
	await bucket.put(studioExportFailureKey(video.id, saved.revision, jobs[0].runId), '{}');
	assert.equal((await studioExportStatus(bucket, video.id, saved.revision)).status, 'failed');
	await Promise.all([1, 2].map(() => queueStudioExport(bucket, bucket, queue, video, 'owner', saved.revision)));
	assert.equal(jobs.length, 2);
	assert.notEqual(jobs[1].runId, jobs[0].runId);
	assert.equal((await studioExportStatus(bucket, video.id, saved.revision)).status, 'queued');
});

test('an export that gave way while it waited answers as the newer one, never as failed', async () => {
	const store = new Bucket();
	const bucket = store as unknown as R2Bucket;
	const options: (R2PutOptions | undefined)[] = [];
	const put = store.put.bind(store);
	store.put = async (key, body, given) => { if (key.endsWith('/spec.json')) options.push(given as R2PutOptions); return put(key, body, given); };
	const queue = { async send() {} };
	const save = async (n: number) => {
		const at = await readStudioProject(bucket, video);
		return (await saveStudioProject(bucket, bucket, video, at.revision, applyTitleEdit(at.project, { kind: 'addTitle', title: { ...overlay, id: `title-${n}`, startMs: 500 + n * 2500 } }))).revision!;
	};
	const older = await save(1);
	await queueStudioExport(bucket, bucket, queue, video, 'owner', older);
	const newer = await save(2);
	await queueStudioExport(bucket, bucket, queue, video, 'owner', newer);
	const [first, second] = options.map((o) => o!.customMetadata!);
	assert.deepEqual([first.line, second.line], ['channel-id', 'channel-id']);
	assert.ok(Number(second.order) > Number(first.order), 'a later version has a higher number, even in the same millisecond');
	assert.deepEqual(await (await bucket.get(studioNewestExportKey(video.id)))!.json(), { exportId: newer, order: Number(second.order) });
	await assert.rejects(queueStudioExport(bucket, bucket, queue, video, 'owner', older), { code: 'project_changed' }, 'an earlier version cannot be exported again');

	const channels = { get: async () => ({ json: async () => ({ id: 'channel-id', userId: 'owner' }) }) };
	const app = buildApp((router) => {
		router.get('/p/:videoId/exports/:exportId', StudioExportGet);
	}, { userId: 'owner' });
	const env = { videos: { get: async () => ({ json: async () => video }) }, channels, MEDIA_PRIVATE: bucket } as never;
	const ask = async (id: string) => ((await (await app.request(`/p/${video.id}/exports/${id}`, {}, env)).json()) as any).data;
	assert.deepEqual(await ask(older), { exportId: older, status: 'queued' }, 'its own answer while it stands');
	await bucket.put(studioExportReplacedKey(video.id, older), JSON.stringify({ by: newer }));
	assert.deepEqual(await ask(older), { exportId: newer, status: 'queued' });
	await bucket.put(studioExportFileKey(video.id, newer), 'mp4');
	assert.deepEqual(await ask(older), { exportId: newer, status: 'ready' });
	assert.equal(await standingExport(bucket, video.id, older), newer);
	await bucket.put(studioExportReplacedKey(video.id, newer), JSON.stringify({ by: older }));
	assert.equal(await standingExport(bucket, video.id, older), older, 'never goes round in circles');
});

test('an export that is slow to be queued does not become the newest over a later version', async () => {
	const bucket = new Bucket() as unknown as R2Bucket;
	const save = async (n: number) => {
		const at = await readStudioProject(bucket, video);
		return (await saveStudioProject(bucket, bucket, video, at.revision, applyTitleEdit(at.project, { kind: 'addTitle', title: { ...overlay, id: `title-${n}`, startMs: 500 + n * 2500 } }))).revision!;
	};
	const newest = async () => (await (await bucket.get(studioNewestExportKey(video.id)))!.json<{ exportId: string }>()).exportId;
	const older = await save(1);
	let newer = '';
	// The older request is past its check when somebody else saves and exports a later version
	await queueStudioExport(bucket, bucket, { async send() {
		newer = await save(2);
		await queueStudioExport(bucket, bucket, { async send() {} }, video, 'owner', newer);
	} } as never, video, 'owner', older);
	assert.equal(await newest(), newer);

	// Both find the same note and write at once: the later version stays
	const older2 = await save(3);
	const get = bucket.get.bind(bucket);
	let newer2 = '';
	(bucket as any).get = async (key: string) => {
		const found = await get(key);
		if (key === studioNewestExportKey(video.id) && !newer2) {
			newer2 = 'pending';
			newer2 = await save(4);
			await queueStudioExport(bucket, bucket, { async send() {} }, video, 'owner', newer2);
		}
		return found;
	};
	await queueStudioExport(bucket, bucket, { async send() {} }, video, 'owner', older2);
	assert.equal(await newest(), newer2);
});

test('a forged source path cannot be saved even when its duration and resolution match', async () => {
	const bucket = new Bucket() as unknown as R2Bucket;
	const base = await readStudioProject(bucket, video);
	base.project.sources[0].path = 'aun:video:another-channel';
	await assert.rejects(() => saveStudioProject(bucket, bucket, video, null, base.project), /video_not_found/);
});

test('a stranded render claim can be requeued once after 15 minutes', async () => {
	const store = new Bucket();
	const bucket = store as unknown as R2Bucket;
	const { project } = await readStudioProject(bucket, video);
	const { revision } = await saveStudioProject(bucket, bucket, video, null, project);
	const jobs: StudioRenderJob[] = [];
	const queue = { async send(job: StudioRenderJob) { jobs.push(job); } };
	await queueStudioExport(bucket, bucket, queue, video, 'owner', revision);
	assert.equal(jobs.length, 1);
	const spec = await store.head(studioExportSpecKey(video.id, revision));
	assert.ok(spec);
	spec.uploaded.setTime(Date.now() - 14 * 60 * 1000);
	assert.equal((await queueStudioExport(bucket, bucket, queue, video, 'owner', revision)).status, 'queued');
	assert.equal(jobs.length, 1);
	spec.uploaded.setTime(Date.now() - 16 * 60 * 1000);
	const heartbeat = await store.put(studioExportHeartbeatKey(video.id, revision, jobs[0].runId), '{}');
	assert.ok(heartbeat);
	await queueStudioExport(bucket, bucket, queue, video, 'owner', revision);
	assert.equal(jobs.length, 1);
	heartbeat.uploaded.setTime(Date.now() - 11 * 60 * 1000);
	await Promise.all([1, 2].map(() => queueStudioExport(bucket, bucket, queue, video, 'owner', revision)));
	assert.equal(jobs.length, 2);
	assert.notEqual(jobs[0].runId, jobs[1].runId);
	assert.deepEqual((await (await store.get(studioExportSpecKey(video.id, revision)))!.json()).supersedes, [jobs[0].runId]);
	await queueStudioExport(bucket, bucket, queue, video, 'owner', revision);
	assert.equal(jobs.length, 2);
	const reclaimed = await store.head(studioExportSpecKey(video.id, revision));
	assert.ok(reclaimed);
	reclaimed.uploaded.setTime(Date.now() - 16 * 60 * 1000);
	await store.put(studioExportFileKey(video.id, revision), 'mp4');
	assert.equal((await queueStudioExport(bucket, bucket, queue, video, 'owner', revision)).status, 'ready');
	assert.equal(jobs.length, 2);
});

test('timeline sources are limited to ready media in the editing channel', async () => {
	const store = new Bucket();
	const videos = store as unknown as R2Bucket;
	const channels = new Bucket();
	await channels.put(video.channelId!, JSON.stringify({ userId: 'owner' }));
	await store.put(video.id, JSON.stringify(video));
	await store.put('other', JSON.stringify({ ...video, id: 'other', channelId: 'foreign' }));
	await store.put('waiting', JSON.stringify({ ...video, id: 'waiting', uploadStatus: 'processing' }));
	const app = buildApp((router) => router.get('/api/studio/projects/:videoId/sources/:sourceId', StudioSourceGet), { userId: 'owner' });
	const env = { videos, channels, MEDIA_PRIVATE: new Bucket() } as never;
	for (const [source, error, status] of [['other', 'video_not_found', 404], ['waiting', 'source_not_ready', 422]] as const) {
		await assert.rejects(resolveTimelineSource(videos, video, source), new RegExp(error));
		const result = await app.request(`/api/studio/projects/${video.id}/sources/${source}`, {}, env);
		assert.equal(result.status, status);
	}
});

test('saves and snapshots only the ready sources referenced by a multi-source timeline', async () => {
	const store = new Bucket();
	const videos = store as unknown as R2Bucket;
	const bucket = new Bucket() as unknown as R2Bucket;
	const second = { ...video, id: 'secondary', duration: 3, uploadStatus: 'ready' };
	await store.put(second.id, JSON.stringify(second));
	const { source } = await resolveTimelineSource(videos, video, second.id);
	const { project } = await readStudioProject(bucket, video);
	const appended = applyStudioTimelineEdit({ ...project, sources: [...project.sources, source] }, {
		op: 'append', trackId: 'video', clip: { id: 'appended', sourceId: source.id, inMs: 0, outMs: 3000 },
	});
	const first = await saveStudioProject(bucket, videos, video, null, appended);
	const jobs: StudioRenderJob[] = [];
	const queue = { async send(job: StudioRenderJob) { jobs.push(job); } };
	await queueStudioExport(bucket, videos, queue, video, 'owner', first.revision);
	const firstSpec = await (await bucket.get(studioExportSpecKey(video.id, first.revision)))!.json<Record<string, unknown>>();
	assert.deepEqual(firstSpec.sources, [{ videoId: video.id, choice: 'original' }, { videoId: second.id }]);
	assert.equal(firstSpec.durationMs, 13000);
	assert.equal(jobs.length, 1);

	// An older client can send the removed clip's metadata even after the source was deleted.
	await store.put(second.id, JSON.stringify({ ...second, isDeleted: true }));
	const legacy = { ...first.project, tracks: project.tracks };
	const next = await saveStudioProject(bucket, videos, video, first.revision, legacy);
	assert.deepEqual(next.project.sources, project.sources);
	await queueStudioExport(bucket, videos, queue, video, 'owner', next.revision);
	const nextSpec = await (await bucket.get(studioExportSpecKey(video.id, next.revision)))!.json<Record<string, unknown>>();
	assert.deepEqual(nextSpec.sources, [{ videoId: video.id, choice: 'original' }]);
});

test('oversized edit settings return 422 at both save and export', async () => {
	const bucket = new Bucket() as unknown as R2Bucket;
	const revision = crypto.randomUUID();
	for (const oversized of ['duration', 'fps'] as const) {
		const source = oversized === 'duration' ? { ...video, duration: (STUDIO_EXPORT_MAX_DURATION_MS + 1000) / 1000 } : video;
		const { project } = await readStudioProject(bucket, source);
		if (oversized === 'fps') project.settings.fps = 121;
		const unsupported = (error: unknown) => error instanceof StudioProjectError && error.status === 422;
		await assert.rejects(() => saveStudioProject(bucket, bucket, source, null, project), unsupported);
		// An oversized revision written by an older build must fail without starting a render.
		await bucket.put(`studio-edits/${video.id}/project.json`, JSON.stringify({ project, revision }));
		await assert.rejects(() => queueStudioExport(bucket, bucket, { async send() { assert.fail('export queued'); } }, source, 'owner', revision), unsupported);
		await bucket.delete(`studio-edits/${video.id}/project.json`);
	}
});

test('localized EDL content accepts BCP-47 and bounds map size, text and font input', async () => {
	const bucket = new Bucket() as unknown as R2Bucket;
	const { project } = await readStudioProject(bucket, video);
	const valid = applyTitleEdit(project, { kind: 'addTitle', title: { ...overlay, text: { 'zh-Hant-TW': '您好', 'ar-EG': 'أهلًا', 'en-GB': 'Welcome' } } });
	assert.equal(studioEdlSchema.safeParse(valid).success, true);
	const track = valid.tracks.find(({ kind }) => kind === 'title')!;
	for (const title of [
		{ ...overlay, text: { 'en\0': 'hello' } },
		{ ...overlay, text: { 'en-1': 'hello' } },
		{ ...overlay, text: { en: 'hello\0world' } },
		{ ...overlay, text: Object.fromEntries(['ar', 'en', 'es', 'fr', 'pt', 'de', 'it', 'tr', 'ja'].map((locale) => [locale, 'Hi'])) },
		{ ...overlay, style: { ...overlay.style, fontFamily: 'N'.repeat(65) } },
	]) {
		track.titles = [title];
		assert.equal(studioEdlSchema.safeParse(valid).success, false);
	}
});

type DraftSteps = NonNullable<Parameters<typeof publishStudioDraft>[6]>;

async function draftHarness(overrides: Partial<DraftSteps> = {}) {
	const app = new Hono();
	const exportId = crypto.randomUUID();
	const videos = new Bucket(), privateStore = new Bucket(), originals = new Bucket();
	const sqlite = new SqliteD1();
	const db = sqlite as unknown as D1Database;
	await saveTier(db, 'studio-test', { name: 'Studio test', perHour: 1, perDay: 1, maxConcurrent: 1, maxChannels: 1 }, 'test', { create: true });
	await assignTier(db, 'owner', 'studio-test', 'test');
	await privateStore.put(studioExportFileKey(video.id, exportId), 'mp4');
	await originals.put(originalPartKey(exportId, exportId, 0), 'mp4');
	const env = { videos, MEDIA_PRIVATE: privateStore, MEDIA_ORIGINALS: originals, TRANSCODE_QUEUE: {}, SEARCH_DB: db, UPLOAD_RATE_LIMIT: 'on' };
	const counts = {
		get sessions() {
			const row = sqlite.db.prepare("SELECT count AS units FROM upload_rate_windows WHERE period = 'day' AND user_id = ? AND operation = ?")
				.get('owner', UPLOAD_SESSION_OPERATION);
			return Number(row?.units ?? 0);
		},
		draftChecks: 0,
		completions: 0,
	};
	const steps: DraftSteps = {
		admit: uploadSessionLimitMiddleware(),
		async checkDraftAllowed(...args) {
			counts.draftChecks++;
			return await overrides.checkDraftAllowed?.(...args) ?? null;
		},
		async completeOriginal(...args) { return await overrides.completeOriginal?.(...args) ?? true; },
		async markUploadComplete(...args) {
			counts.completions++;
			return await overrides.markUploadComplete?.(...args) ?? true;
		},
	};
	app.onError((error, c) => c.json({ error: error.message }, error instanceof StudioProjectError ? error.status : 500));
	app.use('*', async (c, next) => { c.set('userId' as never, 'owner' as never); await next(); });
	app.post('/publish', (c) => publishStudioDraft(c as AppContext, privateStore as unknown as R2Bucket, video, 'owner', 'owner', exportId, steps));
	app.get('/publish', async (c) => c.json(await publicationStatus(c as AppContext, video, exportId, 'draft')));
	return {
		counts, env, exportId,
		publish: () => app.request('/publish', { method: 'POST' }, env),
		getStatus: () => app.request('/publish', { method: 'GET' }, env),
	};
}

test('concurrent draft publications run a single upload and successful replays skip the session gate', async () => {
	const reached = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const h = await draftHarness({ async markUploadComplete() { reached.resolve(); await finish.promise; return true; } });
	const first = h.publish();
	await reached.promise;
	const concurrent = await h.publish();
	assert.deepEqual((await concurrent.json()).data, { videoId: h.exportId, status: 'processing' });
	finish.resolve();
	assert.equal((await first).status, 200);
	const replay = await h.publish();
	assert.deepEqual((await replay.json()).data, { videoId: h.exportId, status: 'processing', reused: true });
	assert.deepEqual(h.counts, { sessions: 1, draftChecks: 1, completions: 1 });
});

test('an incomplete original or failed completion refunds the session and retries the draft limit and upload', async () => {
	let originals = 0;
	let handoffs = 0;
	const h = await draftHarness({
		async completeOriginal() { return ++originals > 1; },
		async markUploadComplete(_env, upload) {
			if (++handoffs > 1) return true;
			const draft = await h.env.videos.get(upload.videoId);
			await h.env.videos.put(upload.videoId, JSON.stringify({ ...await draft!.json(), uploadStatus: 'processing' }));
			return false;
		},
	});
	assert.equal((await h.publish()).status, 503);
	assert.equal(await h.env.videos.head(h.exportId), null);
	assert.equal((await h.publish()).status, 503);
	assert.equal(h.counts.sessions, 0);
	const key = `${studioExportPrefix(video.id, h.exportId)}publish-draft.json`;
	assert.deepEqual(await (await h.env.MEDIA_PRIVATE.get(key))!.json(), { completed: false, sessionCharged: false, expiresAt: 0 });
	const retried = await h.publish();
	assert.equal(retried.status, 200);
	assert.equal((await retried.json()).data.reused, undefined);
	assert.deepEqual(h.counts, { sessions: 1, draftChecks: 3, completions: 2 });
});

test('claim cleanup failure preserves the error and the paid session for the retry', async () => {
	let handoffs = 0;
	const h = await draftHarness({ async markUploadComplete() { return ++handoffs > 1; } });
	const store = h.env.MEDIA_PRIVATE;
	const put = store.put.bind(store);
	let cleanupAttempts = 0;
	mock.method(store, 'put', async (...args: Parameters<Bucket['put']>) => {
		const [key, body] = args;
		if (key.endsWith('publish-draft.json') && JSON.parse(body).expiresAt === 0) {
			assert.equal(JSON.parse(body).sessionCharged, false);
			cleanupAttempts++;
			throw new Error('R2 cleanup unavailable');
		}
		return put(...args);
	});
	const response = await h.publish();
	assert.equal(response.status, 503);
	assert.deepEqual(await response.json(), { error: 'publication_retry' });
	assert.equal(h.counts.sessions, 1);
	assert.equal(cleanupAttempts, 1);
	const key = `${studioExportPrefix(video.id, h.exportId)}publish-draft.json`;
	const claim = await (await store.get(key))!.json();
	assert.equal(claim.sessionCharged, true);
	assert.equal((await h.publish()).status, 200);
	assert.equal(handoffs, 1);
	await put(key, JSON.stringify({ ...claim, expiresAt: 0 }));
	assert.equal((await h.publish()).status, 200);
	assert.deepEqual(h.counts, { sessions: 1, draftChecks: 1, completions: 2 });
});

test('a paid draft claim can finish after interruption without charging another session', async () => {
	const h = await draftHarness();
	const key = `${studioExportPrefix(video.id, h.exportId)}publish-draft.json`;
	await h.env.MEDIA_PRIVATE.put(key, JSON.stringify({ completed: false, sessionCharged: true, expiresAt: 0 }));
	const result = await h.publish();
	assert.equal(result.status, 200);
	assert.equal((await result.json()).data.reused, undefined);
	assert.deepEqual(h.counts, { sessions: 0, draftChecks: 0, completions: 1 });
	assert.deepEqual(await (await h.env.MEDIA_PRIVATE.get(key))!.json(), { completed: true, sessionCharged: true });
});

test('after upload handoff, a failed final claim write keeps the charge and processing status', async () => {
	const h = await draftHarness();
	const store = h.env.MEDIA_PRIVATE;
	const put = store.put.bind(store);
	let failOnce = true;
	mock.method(store, 'put', async (...args: Parameters<Bucket['put']>) => {
		if (args[0].endsWith('publish-draft.json') && JSON.parse(args[1]).completed && failOnce) {
			failOnce = false;
			throw new Error('R2 final write unavailable');
		}
		return put(...args);
	});
	assert.equal((await h.publish()).status, 500);
	const key = `${studioExportPrefix(video.id, h.exportId)}publish-draft.json`;
	assert.deepEqual(await (await store.get(key))!.json(), { completed: false, sessionCharged: true, expiresAt: 0, handoffDone: true });
	assert.deepEqual(await (await h.getStatus()).json(), { videoId: h.exportId, status: 'processing' });
	assert.equal(h.counts.sessions, 1);
	assert.equal((await h.publish()).status, 200);
	assert.deepEqual(h.counts, { sessions: 1, draftChecks: 1, completions: 1 });
});

test('an editor can load their channel video while a moderator cannot access the draft', async () => {
	const videos = new Bucket(), channels = new Bucket();
	await videos.put(video.id, JSON.stringify(video));
	await channels.put(video.channelId!, JSON.stringify({ userId: 'owner', members: [
		{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' },
	] }));
	const env = { videos, channels, MEDIA_PRIVATE: new Bucket() };
	for (const [role, status] of [['editor', 200], ['moderator', 403]] as const) {
		const app = buildApp((router) => router.get('/api/studio/projects/:videoId', StudioProjectGet), { userId: role });
		const response = await app.request(`/api/studio/projects/${video.id}`, {}, env as never);
		assert.equal(response.status, status);
	}
});

test('only an editor can seek through the retained original after replacement', async () => {
	const videos = new Bucket(), channels = new Bucket();
	const privateStore = {
		async head(key: string) { return key === studioOriginalKey(video.id) ? { size: 8 } : null; },
		async get(key: string, options?: { range: { offset: number; length: number } }) {
			assert.equal(key, studioOriginalKey(video.id));
			assert.deepEqual(options?.range, { offset: 2, length: 4 });
			return { body: '2345' };
		},
	};
	await videos.put(video.id, JSON.stringify({ ...video, studioMedia: { active: crypto.randomUUID() } }));
	await channels.put(video.channelId!, JSON.stringify({ userId: 'owner', members: [
		{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' },
	] }));
	const path = '/api/studio/projects/:videoId/original-preview';
	const url = path.replace(':videoId', video.id);
	const env = { videos, channels, MEDIA_PRIVATE: privateStore } as never;
	const app = (userId: string) => buildApp((router) => router.get(path, StudioOriginalPreview), { userId });
	const editor = app('editor');
	const partial = await editor.request(url, { headers: { Range: 'bytes=2-5' } }, env);
	assert.equal(partial.status, 206);
	assert.equal(partial.headers.get('Content-Range'), 'bytes 2-5/8');
	assert.equal(partial.headers.get('Cache-Control'), 'private, no-store');
	assert.equal(await partial.text(), '2345');
	assert.equal((await editor.request(url, { headers: { Range: 'bytes=8-' } }, env)).status, 416);
	assert.equal((await app('moderator').request(url, { headers: { Range: 'bytes=2-5' } }, env)).status, 403);
});

function withSwitch(key: string, on = true): SqliteD1 {
	const db = new SqliteD1();
	db.db.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES (?, ?, 1, 'admin', 'now')").run(key, on ? 1 : 0);
	return db;
}

for (const collaborations of [false, true]) test(`replace and restore use the normal transcode without an upload session and preserve the video${collaborations ? ', with collaborations on' : ''}`, async () => {
	const { enqueueTranscode, applyJobEvent } = await import('../src/lib/media/r2-delivery');
	const { bunnyProvider } = await import('../src/lib/media/providers/bunny');
	const videos = new Bucket();
	await videos.put(video.id, JSON.stringify({ ...video, uploadStatus: 'ready', views: 82, commentsCount: 4, isPublic: true, hasSubtitles: true }));
	const channels = new Bucket(), privateStore = new Bucket();
	await channels.put(video.channelId!, JSON.stringify({ userId: 'owner' }));
	const messages: import('@al-ummah/shared-types').TranscodeJobMessage[] = [];
	const env = {
		videos, channels, MEDIA_PRIVATE: privateStore, TRANSCODE_QUEUE: { async send(message: typeof messages[number]) { messages.push(message); } },
		SEARCH_DB: withSwitch('collaborations', collaborations),
	};
	const mediaEnv = env as unknown as import('../src/lib/media/r2-delivery').MediaEnv;
	const revision = crypto.randomUUID();
	await privateStore.put(studioExportFileKey(video.id, revision), 'edit');
	await privateStore.put(studioOriginalKey(video.id), 'source');
	await privateStore.put(studioExportSpecKey(video.id, revision), JSON.stringify({
		width: 1280, height: 720, fps: 30, durationMs: 10000, titles: [], captionTimingReview: true,
		decor: { template: 'bar', side: 'start', accent: '#bbaacc', logo: false },
	}));
	const app = buildApp((router) => {
		router.use('*', async (c: AppContext, next: Next) => { c.set('channelId', video.channelId!); await next(); });
		router.post('/api/studio/projects/:videoId/exports/:exportId/publish', StudioPublicationCreate);
		router.delete('/api/studio/projects/:videoId/caption-timing-review', StudioCaptionReviewDismiss);
	}, { userId: 'owner' });
	const publish = (mode: 'replace' | 'revert') => app.request(
		`/api/studio/projects/${video.id}/exports/${revision}/publish`,
		{ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) }, env as never,
	);

	assert.equal((await publish('replace')).status, 200);
	assert.equal(messages[0]?.studioSource, revision);
	const queued = await (await videos.get(video.id))!.json();
	assert.equal(bunnyProvider.record(queued)?.status, 'ready');
	assert.equal(queued.r2.replacedBy, collaborations ? 'owner' : undefined, 'who replaced it is known until the new file is live, for the collaborators alone');

	const complete = async (jobId: string) => applyJobEvent(mediaEnv, undefined, {
		videoId: video.id, jobId, at: new Date().toISOString(), type: 'ready', attempt: 1,
		result: { rungs: [], durationSeconds: 10 },
	} as never);
	assert.equal((await complete(messages[0].jobId)).applied, true);
	const edited = await (await videos.get(video.id))!.json();
	assert.equal(bunnyProvider.record(edited), null);
	assert.deepEqual([edited.id, edited.views, edited.commentsCount], [video.id, 82, 4]);
	assert.equal(edited.r2.replacedBy, undefined);
	assert.equal(edited.studioMedia.active, revision);
	assert.equal(edited.studioMedia.captionTimingReview, true);
	const acknowledged = await app.request(`/api/studio/projects/${video.id}/caption-timing-review`, { method: 'DELETE' }, env as never);
	assert.equal(acknowledged.status, 200);
	assert.equal((await (await videos.get(video.id))!.json()).studioMedia.captionTimingReview, undefined);

	const duplicate = await enqueueTranscode(mediaEnv, video.id, 'upload', { force: true, studioPublish: revision });
	assert.equal(duplicate.queued, false);
	assert.equal(messages.length, 1);

	assert.equal((await publish('revert')).status, 200);
	assert.equal(messages[1]?.studioSource, 'original');
	assert.equal((await complete(messages[1].jobId)).applied, true);
	const restored = await (await videos.get(video.id))!.json();
	assert.equal(restored.studioMedia.active, 'original');
	assert.equal(restored.studioMedia.captionTimingReview, undefined);
	await videos.put(video.id, JSON.stringify({ ...restored, hasSubtitles: false }));
	assert.equal((await publish('replace')).status, 200);
	assert.equal((await complete(messages[2].jobId)).applied, true);
	assert.equal((await (await videos.get(video.id))!.json()).studioMedia.captionTimingReview, undefined);
});

test('updating subtitle tracks clears the active and pending caption timing flags', async () => {
	const store = new Bucket();
	const active = crypto.randomUUID();
	const pending = { choice: crypto.randomUUID(), jobId: crypto.randomUUID(), captionTimingReview: true };
	await store.put(video.id, JSON.stringify({ ...video, studioMedia: { active, pending, captionTimingReview: true } }));
	await patchVideo(new R2Repository<VideoObject>(store as unknown as R2Bucket), video.id, { subtitles: [] });
	const saved = await (await store.get(video.id))!.json();
	assert.equal(saved.studioMedia.active, active);
	assert.equal(saved.studioMedia.captionTimingReview, undefined);
	assert.deepEqual(saved.studioMedia.pending, { choice: pending.choice, jobId: pending.jobId });
});

test('an editor can dismiss caption timing review through the channel middleware', async () => {
	const videos = new Bucket(), channels = new Bucket();
	await videos.put(video.id, JSON.stringify({ ...video, studioMedia: { captionTimingReview: true } }));
	await channels.put(video.channelId!, JSON.stringify({ userId: 'owner', members: [
		{ userId: 'editor', role: 'editor' }, { userId: 'moderator', role: 'moderator' },
	] }));
	const env = { videos, channels, MEDIA_PRIVATE: new Bucket() } as never;
	const dismiss = (userId: string) => {
		const app = buildApp((router) => {
			router.use('/api/*', channelIdMiddleware);
			router.delete('/api/studio/projects/:videoId/caption-timing-review', StudioCaptionReviewDismiss);
		}, { userId });
		return app.request(`/api/studio/projects/${video.id}/caption-timing-review`, { method: 'DELETE', headers: { channelId: video.channelId! } }, env);
	};
	assert.equal((await dismiss('moderator')).status, 403);
	assert.equal((await dismiss('editor')).status, 200);
	assert.equal((await (await videos.get(video.id))!.json()).studioMedia.captionTimingReview, undefined);
});
