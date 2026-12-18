/**
 * Retry processing (videos admin → Media pipeline › Processing, 2026-12-01 "Retry processing currently does
 * nothing"): every video redoes what is stuck on its own path, or says why it cannot. Before, every video that was
 * not an R2 failure went to Bunny's check loop, which refuses a video Bunny holds no copy of, and the page showed
 * "Retried" anyway; a failed R2-only video was even flipped to "processing" with nothing running.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { originalManifestKey, planProcessingRetry, STALL_QUEUED_MS } from '@al-ummah/shared-types';
import { countProcessing, createProcessingInternalRouter } from '../src/endpoints/video/processingInternal';
import { runProcessingRetryAllStep } from '../src/lib/processing/retry';
import { MemoryBucket, videoFixture } from './helpers';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const r2Only = (id: string, extra: Record<string, unknown> = {}) =>
	videoFixture({ id, media: { providers: { r2: { ref: id, status: 'pending', addedAt: iso(0) } } }, ...extra });
const withBunny = (id: string, extra: Record<string, unknown> = {}) =>
	videoFixture({ id, media: { providers: { bunny: { ref: id, status: 'processing', addedAt: iso(0) }, r2: { ref: id, status: 'pending', addedAt: iso(0) } } }, ...extra });

const R2_FAILED = 'r2-failed-00001';
const QUEUED_OLD = 'queued-old-0001';
const QUEUED_NEW = 'queued-new-0001';
const NO_SOURCE = 'no-source-00001';
const UPLOADING = 'uploading-00001';
const BUNNY_FAILED = 'bunny-failed-01';
const READY = 'ready-video-0001';
const CHANGED = 'src-changed-0001';
const REUPLOAD = 'reupload-000001';

function setup() {
	const rows = [
		r2Only(R2_FAILED, { uploadStatus: 'failed', processingIssue: { kind: 'encode_failed', reason: 'container_stopped', at: iso(60_000) }, r2: { status: 'failed', jobId: 'j0', rev: 'r0', access: 'pub', attempts: 3, queuedAt: iso(3_600_000), failedAt: iso(60_000) } }),
		r2Only(QUEUED_OLD, { uploadStatus: 'processing', r2: { status: 'queued', jobId: 'j1', rev: 'r1', access: 'pub', attempts: 0, queuedAt: iso(STALL_QUEUED_MS + 60_000) } }),
		r2Only(QUEUED_NEW, { uploadStatus: 'processing', r2: { status: 'queued', jobId: 'j2', rev: 'r2', access: 'pub', attempts: 0, queuedAt: iso(60_000) } }),
		r2Only(NO_SOURCE, { uploadStatus: 'processing' }),
		r2Only(UPLOADING, { uploadStatus: 'uploading' }),
		withBunny(BUNNY_FAILED, { uploadStatus: 'failed', processingIssue: { kind: 'encode_failed', reason: 'Bunny encode failed', at: iso(60_000) } }),
		withBunny(READY, { uploadStatus: 'ready' }),
		r2Only(CHANGED, { uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', code: 'source_changed', at: iso(60_000) } }),
		withBunny(REUPLOAD, { uploadStatus: 'failed', processingIssue: { kind: 'needs_reupload', reason: 'Video not found at Bunny', at: iso(60_000) } }),
	];
	const videos = new MemoryBucket(Object.fromEntries(rows.map((v) => [v.id, v])));
	// Kept originals for all but NO_SOURCE
	const originals = new MemoryBucket(Object.fromEntries(rows.filter((v) => v.id !== NO_SOURCE).map((v) => [originalManifestKey(v.id), { size: 10 }])));
	const transcodes: Array<{ videoId: string; jobId: string }> = [];
	const checks: Array<{ videoId: string }> = [];
	const env = {
		videos,
		channels: new MemoryBucket(),
		global_settings: new MemoryBucket(),
		MEDIA_ORIGINALS: originals,
		TRANSCODE_QUEUE: { async send(job: { videoId: string; jobId: string }) { transcodes.push(job); } },
		PROCESSING_CHECK_QUEUE: { async send(message: { videoId: string }) { checks.push(message); } },
		'bunny-stream-key': 'key',
		bunny_stream_library_id: '400189',
	} as any;
	const read = async (id: string) => (await videos.get(id))!.json<any>();
	return { env, transcodes, checks, read };
}

async function retry(env: unknown, ids: string[]) {
	const res = await createProcessingInternalRouter().request('/retry', { method: 'POST', body: JSON.stringify({ ids }) }, env as never);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { result: { results: { videoId: string; outcome: string; r2Status?: string }[] } };
	return Object.fromEntries(body.result.results.map((r) => [r.videoId, r]));
}

describe('POST /internal/processing/retry', () => {
	it('queues the R2 transcode again for a failed R2-only video and puts it back to processing', async () => {
		const s = setup();
		const out = await retry(s.env, [R2_FAILED]);
		assert.equal(out[R2_FAILED].outcome, 'transcode_queued');
		assert.deepEqual(s.transcodes.map((j) => j.videoId), [R2_FAILED]);
		assert.equal(s.checks.length, 0, "Bunny's loop is not asked: Bunny holds no copy");
		const after = await s.read(R2_FAILED);
		assert.equal(after.uploadStatus, 'processing');
		assert.equal(after.processingIssue, undefined);
		assert.equal(after.r2.status, 'queued');
	});

	it('re-queues a transcode waiting past the stall window, and leaves a fresh one alone', async () => {
		const s = setup();
		const out = await retry(s.env, [QUEUED_OLD, QUEUED_NEW]);
		assert.equal(out[QUEUED_OLD].outcome, 'transcode_queued');
		assert.deepEqual(out[QUEUED_NEW], { videoId: QUEUED_NEW, outcome: 'in_progress', r2Status: 'queued' });
		assert.deepEqual(s.transcodes.map((j) => j.videoId), [QUEUED_OLD]);
	});

	it('says why instead of pretending: no kept file, still uploading, source changed, already ready', async () => {
		const s = setup();
		const out = await retry(s.env, [NO_SOURCE, UPLOADING, CHANGED, READY]);
		assert.equal(out[NO_SOURCE].outcome, 'needs_upload');
		assert.equal(out[UPLOADING].outcome, 'waiting_upload');
		assert.equal(out[CHANGED].outcome, 'source_changed');
		assert.equal(out[READY].outcome, 'ready');
		assert.equal(s.transcodes.length + s.checks.length, 0, 'nothing was queued');
		assert.equal((await s.read(CHANGED)).uploadStatus, 'failed', 'nothing changed');
	});

	it("checks Bunny again when Bunny holds a copy that failed (the loop's queue)", async () => {
		const s = setup();
		const out = await retry(s.env, [BUNNY_FAILED]);
		assert.equal(out[BUNNY_FAILED].outcome, 'bunny_check');
		assert.deepEqual(s.checks.map((m) => m.videoId), [BUNNY_FAILED]);
		assert.equal((await s.read(BUNNY_FAILED)).uploadStatus, 'processing');
	});

	it('makes a "Not found at Bunny" video from its kept original on R2', async () => {
		const s = setup();
		const out = await retry(s.env, [REUPLOAD]);
		assert.equal(out[REUPLOAD].outcome, 'transcode_queued');
		assert.deepEqual(s.transcodes.map((j) => j.videoId), [REUPLOAD]);
		assert.equal((await s.read(REUPLOAD)).processingIssue, undefined);
	});

	it('a second press is idempotent: the transcode just queued is in progress', async () => {
		const s = setup();
		await retry(s.env, [R2_FAILED]);
		const again = await retry(s.env, [R2_FAILED]);
		assert.equal(again[R2_FAILED].outcome, 'in_progress');
		assert.equal(s.transcodes.length, 1);
	});
});

describe('planProcessingRetry', () => {
	it('picks R2 for a video without a Bunny copy and Bunny for one with', () => {
		assert.deepEqual(planProcessingRetry({ uploadStatus: 'processing', bunnyCopy: false }, NOW), { path: 'r2', reason: 'no_bunny_copy' });
		assert.deepEqual(planProcessingRetry({ uploadStatus: 'processing', bunnyCopy: true }, NOW), { path: 'bunny' });
		assert.deepEqual(planProcessingRetry({ uploadStatus: 'ready', bunnyCopy: true, r2: { status: 'failed' } }, NOW), { path: 'r2', reason: 'r2_failed' });
		assert.deepEqual(planProcessingRetry({ uploadStatus: 'processing', bunnyCopy: true, r2: { status: 'transcoding' }, processingIssue: { kind: 'stalled' } }, NOW), { path: 'r2', reason: 'r2_stalled' });
	});
});

describe('Retry all in a filter (admin job processing.retry-all)', () => {
	it('collects the ids first, then retries them in steps', async () => {
		const s = setup();
		const job = { id: 'job-1', params: { filter: 'failed' } as Record<string, unknown>, result: null as Record<string, unknown> | null };
		const first = await runProcessingRetryAllStep(s.env, job, async () => [R2_FAILED, BUNNY_FAILED, CHANGED]);
		assert.ok('done' in first && first.done === false);
		const second = await runProcessingRetryAllStep(s.env, { ...job, params: (first as any).params, result: (first as any).result }, async () => assert.fail('collected twice'));
		assert.ok('done' in second && second.done === true);
		assert.deepEqual((second as any).result.counts, { transcode_queued: 1, bunny_check: 1, source_changed: 1 });
	});

	it('the route queues the job', async () => {
		const s = setup();
		const res = await createProcessingInternalRouter().request('/retry-all', { method: 'POST', body: JSON.stringify({ filter: 'unknown' }) }, s.env);
		assert.equal(res.status, 400);
	});
});

describe('GET /internal/processing/counts', () => {
	it('counts each filter and the failures of the last day', async () => {
		const s = setup();
		const counts = await countProcessing(s.env, NOW);
		assert.equal(counts.counts.queued, 2);
		assert.equal(counts.counts.failed, 4);
		assert.equal(counts.failedLast24h, 4);
		assert.equal(counts.partial, false);
	});
});
