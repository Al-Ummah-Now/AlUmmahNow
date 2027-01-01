/**
 * Producers of subscriber-facing notification events (Story 29.10).
 *
 * api-videos only enqueues: the processor fans the notification out to the
 * channel's subscribers (respecting each subscriber's bell and settings) and
 * de-duplicates per video / live stream, so calling these more than once for
 * the same entity is harmless.
 */

import { isShort, MessageType, newVideoFanout, type VideoFormatInput } from '@al-ummah/shared-types';
import R2Repository, { type WriteChain } from './r2Repo';
import { logger } from './logger';
import { bumpVideoListGenerationNow } from './videoListCache';
import { enqueueFanout, NotificationsEnv } from './notifications';
import { isVideoPubliclyVisible } from './visibility';
import { channelNameParams, type NamedChannel } from './channelName';
import { autoTranscribe } from './captions/auto';
import { holdNotice } from './media/blur-notice';

interface PublishableVideo {
	id: string;
	userId?: string;
	channelId?: string;
	title?: string;
	duration?: number;
	width?: number;
	height?: number;
	format?: 'short' | 'video';
	isPublic?: boolean;
	isHidden?: boolean;
	isDeleted?: boolean;
	uploadStatus?: string;
	scheduledPublishStatus?: string;
	processingCheck?: { loopId?: string };
	processingIssue?: { at?: string };
	/** Brought from YouTube (wiki AUN-YT-IMPORT): never announced to subscribers, it is not new */
	importedFrom?: unknown;
	/** Imported with the date it first came out: not new either, unless a person scheduled it here */
	originalPublishedAt?: string;
	publishedViaSchedule?: boolean;
}

interface EventsEnv extends NotificationsEnv {
	channels: R2Bucket;
}

/**
 * Publicly visible (the shared rule: public, ready, released, not removed) with a channel: subscribers may be told about it.
 * A video imported from YouTube, or with its original publish date, never is: the channel's back catalogue arriving is not news (wiki AUN-YT-IMPORT).
 */
export function isAnnounceable(video: PublishableVideo | null | undefined): boolean {
	return !!video?.channelId && isVideoPubliclyVisible(video) && !video.importedFrom
		&& (!video.originalPublishedAt || video.publishedViaSchedule === true);
}

/** Long-form uploads are highlights; Shorts (Lamahat, shared rule) only reach bell = all. */
export function isHighlightVideo(video: VideoFormatInput): boolean {
	return !isShort(video);
}

/** The channel's name as notification params, every language included (lib/channelName.ts). */
export async function channelNameParamsOf(env: EventsEnv, channelId: string): Promise<Record<string, string>> {
	try {
		return channelNameParams(await new R2Repository<NamedChannel>(env.channels).getObject(channelId));
	} catch (error) {
		logger.warn('[notification-events] Channel lookup failed', { channelId, error });
		return { channelName: '' };
	}
}

/** Tell subscribers about a newly published video (no-op unless announceable). While women are blurred it waits for a picture (media/blur-notice.ts). */
export async function announceNewVideo(env: EventsEnv, video: PublishableVideo): Promise<boolean> {
	if (!isAnnounceable(video)) return false;
	return (await holdNotice(env as never, video.id)) || tellSubscribers(env, video);
}

/** Tells them now: only for an announceable video. */
export async function tellSubscribers(env: EventsEnv, video: PublishableVideo): Promise<boolean> {
	const channelId = video.channelId as string;
	return enqueueFanout(env, newVideoFanout({ ...video, channelId }, await channelNameParamsOf(env, channelId)));
}

/** Tell subscribers a live stream started. */
export async function announceLiveStarted(
	env: EventsEnv,
	stream: { id: string; channelId?: string; userId?: string; title?: string; madeForKids?: boolean },
): Promise<boolean> {
	if (!stream.channelId) return false;
	return enqueueFanout(env, {
		kind: 'live_started',
		channelId: stream.channelId,
		entityId: stream.id,
		isHighlight: true,
		params: { ...(await channelNameParamsOf(env, stream.channelId)), streamTitle: stream.title || '' },
		// The live watch page (web /[locale]/live/[id])
		actionUrl: `/live/${stream.id}`,
		actorUserId: stream.userId,
		...(stream.madeForKids === true ? { madeForKids: true } : {}),
	});
}

export type ProcessingResult = 'ready' | 'failed';

/**
 * Which processing attempt a result belongs to. The processor dedupes the
 * uploader's notification on it, so a redelivered message is stored once while
 * a genuine second result (after an admin retry or a re-upload) still lands.
 * Stable per attempt: a failure keyed by when it was flagged (plus the loop
 * that flagged it, so an admin retry failing in the same millisecond is still
 * a new attempt), otherwise by the processing loop that produced the result.
 */
export function processingAttempt(video: PublishableVideo, status: ProcessingResult): string | undefined {
	const loopId = video.processingCheck?.loopId;
	if (status === 'failed' && video.processingIssue?.at) return `issue:${video.processingIssue.at}${loopId ? `:${loopId}` : ''}`;
	return loopId ? `loop:${loopId}` : undefined;
}

/**
 * Upload processing reached a terminal state: the processor stores the
 * uploader's notification (ready / failed, one per processing attempt) and, when published,
 * subscribers are told (the fan-out skips the uploader).
 *
 * Throws when a message could not be queued, so a queue-driven caller (the
 * processing-check loop) retries and finally dead-letters, which alerts the
 * admins. Repeats are harmless: the processor de-duplicates per video and attempt.
 */
export async function announceProcessingResult(env: EventsEnv, video: PublishableVideo, status: ProcessingResult): Promise<void> {
	if (!env.queue) {
		logger.warn('[notification-events] Queue not bound; processing result not announced', { videoId: video.id, status });
		return;
	}
	await env.queue.send({
		id: crypto.randomUUID(),
		type: status === 'ready' ? MessageType.VideoProcessingCompleted : MessageType.VideoUploadFailed,
		payload: {
			videoId: video.id,
			userId: video.userId,
			channelId: video.channelId,
			title: video.title,
			duration: video.duration,
			attempt: processingAttempt(video, status),
			timestamp: new Date().toISOString(),
		},
		timestamp: Date.now(),
	});
	if (status === 'ready') {
		const published = { ...video, uploadStatus: 'ready' };
		if (isAnnounceable(published) && !(await announceNewVideo(env, published))) {
			throw new Error('Subscriber fan-out could not be queued');
		}
	}
}

interface AnnounceableRecord extends PublishableVideo {
	processingAnnounced?: ProcessingResult;
}

/** The terminal status still waiting for its announcement, or null. */
export function pendingProcessingResult(video: AnnounceableRecord | null | undefined): ProcessingResult | null {
	const status = video?.uploadStatus;
	if (status !== 'ready' && status !== 'failed') return null;
	return video?.processingAnnounced === status ? null : status;
}

/**
 * Announce a terminal status and record it on the video, so the processing
 * loop knows the announcement landed (and repeats it on its next attempt if not).
 * `chain`: the caller wrote the record just before (R2Repository.updateObject).
 */
export async function announceAndRecordProcessingResult(
	env: EventsEnv & { videos: R2Bucket },
	video: AnnounceableRecord,
	status: ProcessingResult,
	chain?: WriteChain,
): Promise<void> {
	// A newly ready video that is publicly visible is now listable: drop cached first
	// pages of GET /api/videos, /api/trending, and /api/recommendations at once so
	// visitors do not see a stale pre-ready snapshot for up to FIRST_PAGE_TTL_SECONDS (30s).
	// Non-public uploads (private, unlisted, draft, scheduled, review-held) stay out of
	// public lists and must not evict the shared caches.
	if (status === 'ready' && isVideoPubliclyVisible({ ...video, uploadStatus: 'ready' })) {
		await bumpVideoListGenerationNow(env);
	}
	await announceProcessingResult(env, video, status);
	const current = await new R2Repository<AnnounceableRecord>(env.videos).updateObject(video.id, (fresh) => {
		if (fresh.uploadStatus !== status || fresh.processingAnnounced === status) return false;
		fresh.processingAnnounced = status;
		return true;
	}, { chain });
	logger.info('[notification-events] Processing result announced', { videoId: video.id, status });
	if (status === 'ready') {
		// Automatic transcription (admin › Captions & translation); never fails the announcement
		if (current) await autoTranscribe(env as never, current as never, undefined);
	}
}
