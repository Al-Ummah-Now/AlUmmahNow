import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	applyTitleEdit, type StudioRenderJob, type StudioTitle, type VideoObject,
} from '@al-ummah/shared-types';
import {
	queueStudioExport, readStudioProject, saveStudioProject, StudioProjectError, studioExportStatus,
} from '../src/lib/studio/projects';
import { StudioProjectGet } from '../src/endpoints/studio/projects';
import { buildApp } from './helpers';

class Bucket {
	private seq = 0;
	private values = new Map<string, { etag: string; body: string }>();
	head = (key: string) => this.get(key);
	async get(key: string) {
		const value = this.values.get(key);
		return value ? { ...value, json: async () => JSON.parse(value.body) } : null;
	}
	async put(key: string, body: string, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
		const old = this.values.get(key);
		if (options?.onlyIf?.etagMatches && old?.etag !== options.onlyIf.etagMatches) return null;
		if (old && options?.onlyIf?.etagDoesNotMatch === '*') return null;
		const next = { etag: String(++this.seq), body };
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
	const saved = await saveStudioProject(bucket, video, base.revision, project);
	assert.equal((await readStudioProject(bucket, video)).revision, saved.revision);
	await assert.rejects(() => saveStudioProject(bucket, video, null, project), (error: unknown) =>
		error instanceof StudioProjectError && error.status === 409);
	const jobs: StudioRenderJob[] = [];
	const queue = { async send(job: StudioRenderJob) { jobs.push(job); } };
	await queueStudioExport(bucket, queue, video, 'owner', saved.revision);
	assert.deepEqual(jobs, [{ kind: 'studio_export', videoId: video.id, exportId: saved.revision }]);
	assert.deepEqual(await studioExportStatus(bucket, video.id, saved.revision), { exportId: saved.revision, status: 'queued' });
});

test('a forged source path cannot be saved even when its duration and resolution match', async () => {
	const bucket = new Bucket() as unknown as R2Bucket;
	const base = await readStudioProject(bucket, video);
	base.project.sources[0].path = 'aun:video:another-channel';
	await assert.rejects(() => saveStudioProject(bucket, video, null, base.project), /unsupported_project/);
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

test('a rendered replacement keeps the old playback until the normal transcode succeeds, and can restore the original', async () => {
	const { enqueueTranscode, applyJobEvent } = await import('../src/lib/media/r2-delivery');
	const { bunnyProvider } = await import('../src/lib/media/providers/bunny');
	const videos = new Bucket();
	await videos.put(video.id, JSON.stringify({ ...video, uploadStatus: 'ready', views: 82, commentsCount: 4, isPublic: true }));
	const messages: import('@al-ummah/shared-types').TranscodeJobMessage[] = [];
	const env = {
		videos, TRANSCODE_QUEUE: { async send(message: typeof messages[number]) { messages.push(message); } },
	} as unknown as import('../src/lib/media/r2-delivery').MediaEnv;
	const revision = crypto.randomUUID();

	await enqueueTranscode(env, video.id, 'upload', { force: true, studioPublish: revision });
	assert.equal(messages[0]?.studioSource, revision);
	const queued = await (await videos.get(video.id))!.json();
	assert.equal(bunnyProvider.record(queued)?.status, 'ready');

	const complete = async (jobId: string) => applyJobEvent(env, undefined, {
		videoId: video.id, jobId, at: new Date().toISOString(), type: 'ready', attempt: 1,
		result: { rungs: [], durationSeconds: 10 },
	} as never);
	assert.equal((await complete(messages[0].jobId)).applied, true);
	const edited = await (await videos.get(video.id))!.json();
	assert.equal(bunnyProvider.record(edited), null);
	assert.deepEqual([edited.id, edited.views, edited.commentsCount], [video.id, 82, 4]);
	assert.equal(edited.studioMedia.active, revision);

	const duplicate = await enqueueTranscode(env, video.id, 'upload', { force: true, studioPublish: revision });
	assert.equal(duplicate.queued, false);
	assert.equal(messages.length, 1);

	await enqueueTranscode(env, video.id, 'upload', { force: true, studioPublish: 'original' });
	assert.equal(messages[1]?.studioSource, 'original');
	assert.equal((await complete(messages[1].jobId)).applied, true);
	assert.equal((await (await videos.get(video.id))!.json()).studioMedia.active, 'original');
});
