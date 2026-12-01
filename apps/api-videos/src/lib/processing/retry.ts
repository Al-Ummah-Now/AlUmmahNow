/**
 * Retry processing (videos admin → Media pipeline › Processing, admin-api /api/processing/retry): each video redoes
 * the work that is actually stuck, on the path it uses (shared-types planProcessingRetry):
 *
 *   R2 transcode failed, stalled, queued past the stall window, or no Bunny copy
 *       → enqueueTranscode (the same queued, idempotent path as "Transcode again" and Process again); a failed
 *         video goes back to processing so the new attempt is announced; when no copy of the file is kept
 *         (no original, no Bunny copy) it says so instead
 *   Bunny holds a copy that is processing or failed
 *       → the flag is cleared and Bunny's check loop runs again now (queue, backoff, DLQ)
 *   nothing to redo (waiting for the upload, already transcoding, ready, source changed, …)
 *       → the reason, per video; nothing changes
 *
 * "Retry all" in a filter is the admin job 'processing.retry-all' (runProcessingRetryAllStep): the ids are
 * collected in its first step, then retried 20 per step, each with the same function. A retried step is safe: a
 * video queued again a moment ago is now "in progress" and is left alone. The last failed attempt flags the
 * admin's Errors page with Retry (lib/admin/jobs.ts).
 */
import {
	originalManifestKey,
	planProcessingRetry,
	PROCESSING_RETRY_ALL_MAX,
	type ProcessingRetryOutcome,
	type ProcessingRetryPlan,
	type ProcessingRetryResult,
} from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { isSourceChanged, usableBunnyRef } from '../media/source-changed';
import { startProcessingLoop, type ProcessingEnv } from './loop';
import type { JobOutcome } from '../admin/jobs';

/** The fields of a video record a retry reads and writes. */
export interface RetryVideo {
	id?: string;
	uploadStatus?: string;
	isDeleted?: boolean;
	abandoned?: unknown;
	processingIssue?: { kind: string; code?: string; reason?: string; at?: string };
	processingCheck?: { bunnyMissing?: boolean } & Record<string, unknown>;
	processingAnnounced?: 'ready' | 'failed';
	r2?: { status: string; queuedAt?: string; jobId?: string };
	media?: unknown;
}

export interface RetryEnv extends ProcessingEnv {
	MEDIA_ORIGINALS?: R2Bucket;
	TRANSCODE_QUEUE?: Queue;
}

/** Bunny holds a copy that counts: a usable ref the check loop did not find missing. */
export function hasBunnyCopy(video: RetryVideo): boolean {
	return !!usableBunnyRef(video) && !video.processingCheck?.bunnyMissing;
}

/** The plan of one stored video (what the page shows as its next step, and what a retry does). */
export function planFor(video: RetryVideo | null | undefined, now: number): ProcessingRetryPlan {
	if (!video) return planProcessingRetry(null, now);
	return planProcessingRetry({ ...video, bunnyCopy: hasBunnyCopy(video) }, now);
}

/** Whether the kept original of the upload is there: true, false, or null when it cannot be told (no binding, error). */
async function originalKept(env: RetryEnv, videoId: string): Promise<boolean | null> {
	if (!env.MEDIA_ORIGINALS) return null;
	try {
		return (await env.MEDIA_ORIGINALS.head(originalManifestKey(videoId))) !== null;
	} catch (error) {
		logger.warn('[ProcessingRetry] Could not check the kept original', { videoId, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

const result = (videoId: string, outcome: ProcessingRetryOutcome, extra: Omit<ProcessingRetryResult, 'videoId' | 'outcome'> = {}): ProcessingRetryResult => ({ videoId, outcome, ...extra });

/** Queue the R2 transcode again, then put a failed video back to processing (its new attempt is announced again). */
async function retryOnR2(env: RetryEnv, id: string, video: RetryVideo, plan: Extract<ProcessingRetryPlan, { path: 'r2' }>): Promise<ProcessingRetryResult> {
	// The transcode reads our kept original, else Bunny's copy: with neither there is nothing to transcode
	// (a video marked for re-upload has no Bunny copy worth reading: Bunny lost or refused it)
	if (plan.reason === 'reupload_from_original' || !hasBunnyCopy(video)) {
		if ((await originalKept(env, id)) === false) {
			return result(id, plan.reason === 'reupload_from_original' ? 'needs_reupload' : 'needs_upload', { why: 'no kept original and no Bunny copy' });
		}
	}
	const { enqueueTranscode } = await import('../media/r2-delivery');
	const queued = await enqueueTranscode(env as never, id, 'retry', { force: true });
	if (!queued.queued) {
		if (queued.why === 'video not found' || queued.why === 'video is deleted') return result(id, 'not_found', { why: queued.why });
		return result(id, 'error', { why: queued.why ?? 'not queued' });
	}
	await new R2Repository<RetryVideo>(env.videos).updateObject(id, (fresh) => {
		// Only the attempt just queued: a later one decides for itself
		if (fresh.r2?.jobId !== queued.jobId) return false;
		if (fresh.uploadStatus !== 'failed' && !fresh.processingIssue) return false;
		if (fresh.uploadStatus === 'ready') return false;
		delete fresh.processingIssue;
		if (fresh.uploadStatus === 'failed') {
			fresh.uploadStatus = 'processing';
			delete fresh.processingAnnounced;
		}
		return true;
	});
	return result(id, 'transcode_queued', { ...(queued.jobId ? { jobId: queued.jobId } : {}), why: plan.reason });
}

/** Clear the flag and run Bunny's check loop again now (unchanged from the first Retry processing). */
async function retryOnBunny(env: RetryEnv, id: string): Promise<ProcessingRetryResult> {
	let changed = false;
	await new R2Repository<RetryVideo>(env.videos).updateObject(id, (fresh) => {
		changed = isSourceChanged(fresh);
		if (changed) return false;
		if (!fresh.processingIssue && fresh.uploadStatus !== 'failed') return false;
		delete fresh.processingIssue;
		if (fresh.uploadStatus === 'failed') {
			fresh.uploadStatus = 'processing';
			// The retried attempt gets its own "ready" / "failed" announcement
			delete fresh.processingAnnounced;
		}
		return true;
	});
	if (changed) return result(id, 'source_changed');
	const loop = await startProcessingLoop(env, id, { reason: 'admin-retry', force: true, initialDelaySeconds: 0 });
	return loop.started ? result(id, 'bunny_check') : result(id, 'error', { why: loop.why ?? 'check not started' });
}

/** Retry one video on its own path; never throws (an error is that video's outcome). */
export async function retryVideo(env: RetryEnv, id: string, now = Date.now()): Promise<ProcessingRetryResult> {
	try {
		const video = await new R2Repository<RetryVideo>(env.videos).getObject(id);
		const plan = planFor(video, now);
		let outcome: ProcessingRetryResult;
		if (plan.path === 'none') {
			outcome = result(id, plan.outcome, plan.outcome === 'in_progress' && (video?.r2?.status === 'queued' || video?.r2?.status === 'transcoding') ? { r2Status: video.r2.status } : {});
		} else if (plan.path === 'r2') {
			outcome = await retryOnR2(env, id, video!, plan);
		} else {
			outcome = await retryOnBunny(env, id);
		}
		logger.debug('[ProcessingRetry] Video', { videoId: id, path: plan.path, outcome: outcome.outcome });
		return outcome;
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		logger.error('[ProcessingRetry] Retry failed', { videoId: id, error: why });
		return result(id, 'error', { why });
	}
}

// ---------------------------------------------------------------------------
// Retry all in a filter (admin job 'processing.retry-all')
// ---------------------------------------------------------------------------

export const PROCESSING_RETRY_TARGET = 'processing-retry';
/** Videos retried per job step (each is a few reads and at most two queue sends) */
export const RETRY_ALL_PER_STEP = 20;

interface RetryAllParams {
	filter: string;
	ids?: string[];
	offset?: number;
}

type RetryAllResult = { total: number; done: number; counts: Partial<Record<ProcessingRetryOutcome, number>>; errors: { videoId: string; why: string }[] };

/** Ids of every video in one filter, oldest pages first, at most PROCESSING_RETRY_ALL_MAX (the job's first step). */
export type FilterIds = (env: RetryEnv, filter: string, max: number) => Promise<string[]>;

export async function runProcessingRetryAllStep(env: RetryEnv, job: { id: string; params: Record<string, unknown>; result?: Record<string, unknown> | null }, collect: FilterIds): Promise<JobOutcome> {
	const params = job.params as unknown as RetryAllParams;
	if (typeof params.filter !== 'string') throw new Error('processing.retry-all needs a filter');
	if (!params.ids) {
		const ids = await collect(env, params.filter, PROCESSING_RETRY_ALL_MAX);
		logger.info('[ProcessingRetry] Retry all collected', { jobId: job.id, filter: params.filter, count: ids.length });
		return { done: false, params: { ...params, ids, offset: 0 }, result: { total: ids.length, done: 0, counts: {}, errors: [] } };
	}
	const prior = (job.result ?? {}) as Partial<RetryAllResult>;
	const acc: RetryAllResult = { total: params.ids.length, done: prior.done ?? 0, counts: { ...(prior.counts ?? {}) }, errors: [...(prior.errors ?? [])] };
	const offset = params.offset ?? 0;
	const batch = params.ids.slice(offset, offset + RETRY_ALL_PER_STEP);
	for (const id of batch) {
		const r = await retryVideo(env, id);
		acc.counts[r.outcome] = (acc.counts[r.outcome] ?? 0) + 1;
		if (r.outcome === 'error' && acc.errors.length < 50) acc.errors.push({ videoId: id, why: r.why ?? 'error' });
	}
	acc.done = Math.min(acc.total, offset + batch.length);
	const next = offset + RETRY_ALL_PER_STEP;
	if (next < params.ids.length) return { done: false, params: { ...params, offset: next }, result: acc };
	logger.info('[ProcessingRetry] Retry all done', { jobId: job.id, filter: params.filter, total: acc.total, counts: acc.counts });
	// Videos whose retry could not be queued fail the job: its retry (and the Errors page item) runs them again
	if (acc.errors.length) throw new Error(`${acc.errors.length} of ${acc.total} videos could not be retried: ${acc.errors.slice(0, 3).map((e) => `${e.videoId} (${e.why})`).join(', ')}`);
	return { done: true, result: acc };
}
