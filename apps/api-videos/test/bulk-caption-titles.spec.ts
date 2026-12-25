import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VIDEO_REVIEW_SETTINGS_KEY, clearVideoReviewSettingsCache } from '@al-ummah/shared-types';
import type { BulkCaptionTitleChoice, BulkCaptionTitleRequest, BulkCaptionTitleResponse } from '@al-ummah/shared-types';
import { BulkCaptionTitles } from '../src/endpoints/video/bulkCaptionTitles';
import { JobsQueue, MemoryBucket, MemoryQueue, buildApp, drainJobs } from './helpers';
import { SqliteD1 } from './search-sqlite-d1';

const OWNER = 'usr_' + 'b'.repeat(32);
const CHANNEL = 'channel-one';
const PAIR = { en: 'The Book of Zakah', ar: 'شرح كتاب الزكاة' };

async function harness() {
	const env = {
		videos: new MemoryBucket(), channels: new MemoryBucket(), subtitles: new MemoryBucket(),
		SEARCH_DB: new SqliteD1() as unknown as D1Database, queue: new MemoryQueue(), ADMIN_JOBS_QUEUE: new JobsQueue(),
	};
	await env.channels.put(CHANNEL, JSON.stringify({ id: CHANNEL, userId: OWNER }));
	const app = buildApp((router) => router.post('/titles', BulkCaptionTitles), { userId: OWNER });
	const request = (body: BulkCaptionTitleRequest) => app.request('/titles', {
		method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
	}, env);
	const call = async (body: BulkCaptionTitleRequest) => {
		const response = await request(body);
		assert.equal(response.status, 200, await response.clone().text());
		return (await response.json() as { result: BulkCaptionTitleResponse }).result;
	};
	const put = async (videoId: string, title = 'Untitled', suggestion?: Partial<typeof PAIR>, channelId = CHANNEL) => {
		await env.videos.put(videoId, JSON.stringify({ id: videoId, title, channelId, userId: OWNER, titleLocalized: { fr: 'Autre titre', ar: 'بدون عنوان' } }));
		if (suggestion) await env.subtitles.put(`${videoId}/title-suggestion.json`, JSON.stringify({ suggestion }));
	};
	const read = (id: string) => JSON.parse(env.videos.store.get(id)!);
	const preview = async (ids: string[]) => (await call({ action: 'preview', channelId: CHANNEL, ids })).preview!;
	const finalJob = async (jobId: string) => (await call({ action: 'status', channelId: CHANNEL, jobId })).job!;
	return { env, call, request, put, read, preview, finalJob };
}

test('queues a confirmed batch once, skips videos without suggestions and reverts one title from its history', async () => {
	const { env, call, request, put, read, preview, finalJob } = await harness();
	// The generated titles are seeded. No processor binding or paid AI can be used.
	await put('p', 'Untitled', PAIR);
	await put('partial', 'Untitled', { ar: PAIR.ar });
	await put('hand', 'A title by the creator', PAIR);
	await put('missing');
	await put('other', 'Untitled', PAIR, 'different-channel');
	// A placeholder in all present languages is eligible without explicit overwrite.
	for (const id of ['p', 'partial']) {
		const video = read(id);
		delete video.titleLocalized.fr;
		await env.videos.put(id, JSON.stringify(video));
	}
	const rows = await preview(['p', 'partial', 'hand', 'missing', 'other']);
	assert.deepEqual(rows.map((item) => item.status), ['ready', 'ready', 'ready', 'no_suggestion', 'unavailable']);
	assert(rows[2].status === 'ready' && rows[2].handSet);
	const items = rows.map((row): BulkCaptionTitleChoice => row.status === 'ready' ? { videoId: row.videoId, review: row.review } : { videoId: row.videoId });
	const command = { action: 'apply' as const, channelId: CHANNEL, operationId: crypto.randomUUID(), items };
	const created = (await call(command)).job!;
	assert.equal(created.status, 'queued');
	assert.equal(read('p').title, 'Untitled');
	assert.equal((await call(command)).job!.id, created.id);
	assert.equal(env.ADMIN_JOBS_QUEUE.sent.length, 1);
	await drainJobs(env);
	const job = await finalJob(created.id);
	assert.equal(job.status, 'succeeded');
	assert.deepEqual(job.items.map((item) => item.status), ['replaced', 'replaced', 'changed', 'no_suggestion', 'unavailable']);
	assert.deepEqual(read('p').titleLocalized, PAIR);
	assert.equal(read('partial').title, 'Untitled');
	assert.equal(read('partial').titleLocalized.ar, PAIR.ar);
	assert.equal(read('hand').title, 'A title by the creator');
	assert.equal(read('other').title, 'Untitled');
	assert.equal((await preview(['p']))[0].status, 'no_suggestion');

	const undo = { action: 'undo' as const, channelId: CHANNEL, jobId: created.id, videoId: 'p' };
	assert.equal((await call(undo)).undone, true);
	assert.equal((await call(undo)).undone, true);
	assert.equal(read('p').title, 'Untitled');
	assert.deepEqual(read('p').titleLocalized, { ar: 'بدون عنوان' });
	assert(read('p').captionTitleReplacement.undoneAt);
	assert.equal(read('partial').titleLocalized.ar, PAIR.ar);
	await call(command);
	await drainJobs(env);
	assert.equal(read('p').title, 'Untitled');
	assert.equal((await request({ ...undo, channelId: 'different-channel' })).status, 403);
});

test('confirms hand-set titles individually and refuses a stale preview or undo', async () => {
	const { env, call, request, put, read, preview, finalJob } = await harness();
	await put('hand', 'Original wording', PAIR);
	await put('changed', 'Original wording', PAIR);
	const rows = await preview(['hand', 'changed']);
	const items = rows.flatMap((row): BulkCaptionTitleChoice[] => row.status === 'ready' ? [{ videoId: row.videoId, review: row.review, overwrite: true }] : []);
	await put('changed', 'A newer human title');
	const job = (await call({ action: 'apply', channelId: CHANNEL, operationId: crypto.randomUUID(), items })).job!;
	await drainJobs(env);
	assert.deepEqual((await finalJob(job.id)).items.map((row) => row.status), ['replaced', 'changed']);
	assert.deepEqual(read('hand').titleLocalized, { ...PAIR, fr: 'Autre titre' });
	assert.equal(read('changed').title, 'A newer human title');
	const edited = { ...read('hand'), title: 'A newer title after replacement' };
	await env.videos.put('hand', JSON.stringify(edited));
	assert.equal((await request({ action: 'undo', channelId: CHANNEL, jobId: job.id, videoId: 'hand' })).status, 409);
	assert.equal(read('hand').title, edited.title);
});

test('previews an unlocalized Arabic title under Arabic and preserves it when adding English', async () => {
	const { env, call, put, read, preview } = await harness();
	const original = 'درس في الأوقاف';
	await put('legacy', original, { en: PAIR.en });
	const video = read('legacy');
	delete video.titleLocalized;
	await env.videos.put('legacy', JSON.stringify(video));
	const [row] = await preview(['legacy']);
	assert(row.status === 'ready' && row.handSet);
	assert.deepEqual(row.current, { ar: original });
	const job = (await call({ action: 'apply', channelId: CHANNEL, operationId: crypto.randomUUID(), items: [{ videoId: 'legacy', review: row.review, overwrite: true }] })).job!;
	await drainJobs(env);
	assert.deepEqual(read('legacy').titleLocalized, { en: PAIR.en, ar: original });
	assert.equal((await call({ action: 'undo', channelId: CHANNEL, jobId: job.id, videoId: 'legacy' })).undone, true);
	assert.equal(read('legacy').title, original);
	assert.equal(read('legacy').titleLocalized, undefined);
});

test('delivers large batches in steps and retries only transiently failed items', async () => {
	const { env, call, put, preview, finalJob, read } = await harness();
	const ids = Array.from({ length: 13 }, (_, i) => `video-${i}`);
	for (const id of ids) await put(id, 'Original wording', PAIR);
	const items = (await preview(ids)).flatMap((row): BulkCaptionTitleChoice[] =>
		row.status === 'ready' ? [{ videoId: row.videoId, review: row.review, overwrite: true }] : []);
	const job = (await call({ action: 'apply', channelId: CHANNEL, operationId: crypto.randomUUID(), items })).job!;
	const originalGet = env.videos.get.bind(env.videos);
	env.videos.get = async (key: string) => { if (key === ids[12]) throw new Error('temporarily unavailable'); return originalGet(key); };
	assert.equal(await drainJobs(env, 1), 1);
	assert.equal((await finalJob(job.id)).items.length, 12);
	await drainJobs(env);
	assert.equal((await finalJob(job.id)).items[12]?.status, 'failed');
	env.videos.get = originalGet;
	const retry = (await call({ action: 'retry', channelId: CHANNEL, jobId: job.id, operationId: crypto.randomUUID() })).job!;
	assert.equal(retry.items.length, 12);
	await drainJobs(env);
	assert.equal((await finalJob(retry.id)).items.filter((row) => row.status === 'replaced').length, 13);
	assert.equal(read(ids[12]).captionTitleReplacement.jobId, job.id);
	assert.equal((await call({ action: 'undo', channelId: CHANNEL, jobId: retry.id, videoId: ids[0] })).undone, true);
});

test('a title replaced on a cleared video is checked by the review of uploads', async () => {
	clearVideoReviewSettingsCache();
	const { env, call, put, read, preview } = await harness();
	const queue = new MemoryQueue();
	Object.assign(env, { MODERATION_QUEUE: queue, VIDEO_REVIEW_ALLOWED: 'true', global_settings: new MemoryBucket({ [VIDEO_REVIEW_SETTINGS_KEY]: { mode: 'enforce' } }) });
	await put('p', 'Untitled', PAIR);
	await env.videos.put('p', JSON.stringify({ ...read('p'), titleLocalized: undefined, review: { status: 'approved', reviewId: 'r1', timing: 'pre', since: 'x' } }));
	const [row] = await preview(['p']);
	assert(row.status === 'ready');
	await call({ action: 'apply', channelId: CHANNEL, operationId: crypto.randomUUID(), items: [{ videoId: 'p', review: row.review }] });
	await drainJobs(env);
	const [check] = queue.messages.filter((m) => m.payload.trigger === 'metadata_edit');
	assert(check.payload.metadataText.includes(PAIR.en));
	assert.deepEqual([read('p').review.reviewId, read('p').review.edit.reviewId], ['r1', check.payload.reviewId]);
});
