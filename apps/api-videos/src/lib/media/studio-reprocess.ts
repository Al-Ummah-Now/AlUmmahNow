import {
	originalManifestKey, reportNeedsAction, studioFailureKind, studioVideoStatus, type ErrorReporterEnv,
	type ExecutionContextLike, type StudioProcessingFailure, type StudioReprocessOutcome,
} from '@al-ummah/shared-types';
import { readFailedJobs, toVideoFailure } from './failures';
import { enqueueTranscode, needsActionKey, pushMediaLive, type MediaEnv, type MediaVideo } from './r2-delivery';
import type { OriginalsEnv } from './originals';
import { isVideoRemoved } from '../visibility';
import type { z } from 'zod';
import type { Video } from '../types';
import { logger } from '../logger';

type StudioVideo = z.infer<typeof Video> & MediaVideo;
type Env = MediaEnv & OriginalsEnv;

export const REPROCESS_PAGE_SIZE = 20;
export const REPROCESS_COOLDOWN_MS = 5 * 60_000;
export const REPROCESS_VIDEO_LIMIT = 3;
export const REPROCESS_CHANNEL_LIMIT = 20;
const DAY_MS = 24 * 60 * 60_000;

export async function studioProcessingFailures(env: Env, videos: StudioVideo[]): Promise<Map<string, StudioProcessingFailure>> {
	const failed = videos.filter((video) => !video.abandoned && studioFailureKind(video) === 'upload' && studioVideoStatus(video) === 'failed');
	const jobs = await readFailedJobs(env, failed.map(({ id }) => id));
	const results = new Map<string, StudioProcessingFailure>();
	for (let start = 0; start < failed.length; start += 5) {
		await Promise.all(failed.slice(start, start + 5).map(async (video) => {
			const failure = toVideoFailure(video.id, video, jobs.get(video.id) ?? null);
			if (failure?.reason === 'source_changed') {
				results.set(video.id, { reason: failure.reason, recovery: 'contact_team' });
			} else if (failure?.cause === 'file') {
				results.set(video.id, { reason: failure.reason, recovery: 'upload_again' });
			} else {
				const original = await env.MEDIA_ORIGINALS?.head(originalManifestKey(video.id)).catch((error) => {
					logger.warn('[Studio reprocess] Failed to check original', { videoId: video.id, error: String(error) });
					return undefined;
				});
				const active = video.r2?.status === 'queued' || video.r2?.status === 'transcoding' || video.r2?.status === 'ready';
				const reason = failure?.reason ?? 'unknown';
				results.set(video.id, original === null
					? { reason: 'source_missing', recovery: 'upload_again' }
					: { reason, recovery: original && !active ? 'process_again' : 'contact_team' });
			}
		}));
	}
	return results;
}

/** One SQLite write serializes admission across requests, including requests for different videos. */
export async function reserveStudioRetry(db: D1Database, input: {
	id: string; channelId: string; videoId: string; actorId: string; now: number;
}): Promise<'reserved' | 'cooldown' | 'team_review'> {
	const { id, channelId, videoId, actorId, now } = input;
	const row = await db.prepare(`
		INSERT INTO studio_reprocess_attempts (id, channel_id, video_id, actor_id, attempted_at, outcome)
		SELECT ?1, ?2, ?3, ?4, ?5, CASE
			WHEN (SELECT COUNT(*) FROM studio_reprocess_attempts WHERE video_id = ?3
				AND attempted_at > ?6 AND outcome IN ('reserved', 'queued')) >= ?8
			  OR (SELECT COUNT(*) FROM studio_reprocess_attempts WHERE channel_id = ?2
				AND attempted_at > ?6 AND outcome IN ('reserved', 'queued')) >= ?9 THEN 'team_review'
			WHEN EXISTS (SELECT 1 FROM studio_reprocess_attempts WHERE video_id = ?3
				AND attempted_at > ?7 AND outcome IN ('reserved', 'queued')) THEN 'cooldown'
			ELSE 'reserved' END
		RETURNING outcome
	`).bind(id, channelId, videoId, actorId, now, now - DAY_MS, now - REPROCESS_COOLDOWN_MS, REPROCESS_VIDEO_LIMIT, REPROCESS_CHANNEL_LIMIT)
		.first<{ outcome: 'reserved' | 'cooldown' | 'team_review' }>();
	if (!row) throw new Error('Studio reprocess attempt was not recorded');
	return row.outcome;
}

export async function auditStudioRetry(db: D1Database, channelId: string, videoId: string | null, actorId: string, outcome: StudioReprocessOutcome | 'denied'): Promise<void> {
	await db.prepare('INSERT INTO studio_reprocess_attempts (id, channel_id, video_id, actor_id, attempted_at, outcome) VALUES (?, ?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), channelId, videoId, actorId, Date.now(), outcome).run();
}

export async function retryStudioVideo(
	env: Env & { SEARCH_DB: D1Database }, ctx: ExecutionContextLike | undefined, channelId: string, videoId: string, actorId: string,
): Promise<StudioReprocessOutcome> {
	const db = env.SEARCH_DB;
	let video: StudioVideo | undefined;
	let failure: StudioProcessingFailure | undefined;
	try {
		video = await (await env.videos.get(videoId))?.json<StudioVideo>();
		if (video?.channelId === channelId && !video.isDeleted && !isVideoRemoved(video)) {
			failure = (await studioProcessingFailures(env, [video])).get(videoId);
		}
	} catch (error) {
		logger.warn('[Studio reprocess] Could not read video', { videoId, error: String(error) });
		await auditStudioRetry(db, channelId, videoId, actorId, 'unavailable');
		return 'unavailable';
	}
	if (!video || failure?.recovery !== 'process_again') {
		const outcome = failure?.recovery === 'upload_again' ? 'upload_again' : 'skipped';
		await auditStudioRetry(db, channelId, videoId, actorId, outcome);
		return outcome;
	}
	const id = crypto.randomUUID();
	const admission = await reserveStudioRetry(db, { id, channelId, videoId, actorId, now: Date.now() });
	if (admission === 'team_review') {
		reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
			key: needsActionKey(videoId),
			source: 'processing',
			title: 'Creator reached the video processing retry limit',
			message: 'Studio asked for another attempt from the stored original. Review the last failure before retrying.',
			itemType: 'video',
			itemId: videoId,
			itemUrl: `/delivery?video=${encodeURIComponent(videoId)}#transcode-troubleshooting`,
			retry: { kind: 'service', service: 'api-videos', path: '/internal/media/retry', body: { videoId, onlyFailed: true, studioChannelId: channelId } },
			retryLabel: 'Transcode again',
			extra: { channelId, failureReason: failure.reason },
		});
	}
	if (admission !== 'reserved') return admission;
	const result = await queueStudioVideo(env, video, channelId);
	const outcome = result.queued ? 'queued' : result.why === 'no longer failed' ? 'skipped' : 'unavailable';
	await db.prepare('UPDATE studio_reprocess_attempts SET outcome = ? WHERE id = ?').bind(outcome, id).run();
	if (result.queued) {
		const latest = await env.videos.get(videoId).then((object) => object?.json<MediaVideo>()).catch(() => null);
		pushMediaLive(env, ctx, latest ?? null);
	}
	return outcome;
}

function queueStudioVideo(env: Env, video: StudioVideo, channelId: string) {
	return enqueueTranscode(env, video.id, 'retry', {
		force: true,
		studioRetry: { channelId, jobId: video.r2?.jobId, dateModified: video.dateModified },
	});
}

/** Errors-page Retry after a creator hits the limit. Uses the same scope and source checks. */
export async function retryStudioVideoAsAdmin(env: Env, channelId: string, videoId: string) {
	const video = await (await env.videos.get(videoId))?.json<StudioVideo>();
	if (!video || video.channelId !== channelId || video.isDeleted || isVideoRemoved(video)) {
		return { queued: false, why: 'video not found' };
	}
	if (studioVideoStatus(video) !== 'failed') return { queued: false, why: 'no longer failed' };
	const failure = (await studioProcessingFailures(env, [video])).get(videoId);
	return failure?.recovery === 'process_again' ? queueStudioVideo(env, video, channelId) : { queued: false, why: 'no longer retryable' };
}


export async function anonymizeStudioRetries(db: D1Database, actorId: string): Promise<void> {
	await db.prepare('UPDATE studio_reprocess_attempts SET actor_id = NULL WHERE actor_id = ?').bind(actorId).run();
}
