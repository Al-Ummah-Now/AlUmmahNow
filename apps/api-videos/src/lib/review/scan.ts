/**
 * Queue the automated check of a video (docs/specs/VIDEO-REVIEW.md §3).
 *
 * One scan per review. Upload reviews are sent when the R2 transcode reports ready with the review
 * media (frames + audio) or fails for good (partial: metadata and thumbnail only); a video that is
 * never transcoded is scanned at once (partial). Resubmits and live VODs call this directly; an
 * edited text goes through queueEditCheck. Never throws: a scan that cannot be queued leaves an
 * enforce-mode video held, never published (the admin "stuck checking" view finds it).
 */
import {
	MessageType,
	effectiveReviewMode,
	isReviewCleared,
	readVideoReviewSettings,
	scansInMode,
	type ReviewExtractionOptions,
	type ReviewSettingsBucket,
	type VideoReviewScanPayload,
	type VideoReviewSettings,
	type VideoReviewShadowMarker,
	type VideoReviewState,
} from '@al-ummah/shared-types';
import R2Repository, { type WriteChain } from '../r2Repo';
import { logger } from '../logger';
import { videoScanAbout, videoScanText } from '../moderation-scan';

export interface ReviewScanEnv {
	videos: R2Bucket;
	global_settings?: unknown;
	MODERATION_QUEUE?: { send(message: unknown): Promise<unknown> };
	VIDEO_REVIEW_ALLOWED?: string;
}

interface ScannableVideo {
	id: string;
	userId?: string;
	channelId?: string | null;
	title?: string;
	description?: string;
	category?: string | null;
	tags?: string[];
	titleLocalized?: Record<string, string>;
	descriptionLocalized?: Record<string, string>;
	thumbnailUrl?: string;
	review?: VideoReviewState;
	reviewShadow?: VideoReviewShadowMarker;
	csamTakedown?: unknown;
}

/** The transcode job's review options, or undefined when review is off here (no extraction). */
export async function reviewExtractionFor(env: Pick<ReviewScanEnv, 'global_settings' | 'VIDEO_REVIEW_ALLOWED'>): Promise<ReviewExtractionOptions | undefined> {
	const settings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
	if (!scansInMode(effectiveReviewMode(settings, env.VIDEO_REVIEW_ALLOWED))) return undefined;
	return { frameIntervalSeconds: settings.frameIntervalSeconds, sceneThreshold: settings.sceneThreshold, maxFrames: settings.maxFrames };
}

/** What starts a review's scan; edited text has a check of its own (queueEditCheck). */
export type ScanTrigger = Exclude<VideoReviewScanPayload['trigger'], 'metadata_edit'>;

/** Opens the check of an edited text beside the review it belongs to, and says its id. */
export function openEditCheck(review: VideoReviewState, now: Date): string {
	const reviewId = crypto.randomUUID();
	const of = review.edit?.reviewId === review.reviewId ? review.edit.of : review.reviewId;
	review.edit = { reviewId, of, queuedAt: now.toISOString() };
	return reviewId;
}

/** The check of a video's text as it is now. */
const textCheckPayload = (video: ScannableVideo, review: VideoReviewState, reviewId: string, mode: VideoReviewScanPayload['mode'], settings: VideoReviewSettings, now: Date): VideoReviewScanPayload => ({
	videoId: video.id,
	reviewId,
	channelId: video.channelId ?? undefined,
	ownerId: video.userId,
	timing: review.timing,
	mode,
	metadataText: videoScanText(video),
	about: videoScanAbout(video),
	trigger: 'metadata_edit',
	settings,
	queuedAt: now.toISOString(),
});

/** Queues the check of a video's text again, under the id it has (recheck.ts). Changes nothing on the video; throws when it cannot. */
export async function requeueTextCheck(env: ReviewScanEnv, video: ScannableVideo, review: VideoReviewState, reviewId: string, mode: VideoReviewScanPayload['mode'], settings: VideoReviewSettings, now: Date): Promise<void> {
	await env.MODERATION_QUEUE!.send({ id: crypto.randomUUID(), type: MessageType.VideoReviewScan, payload: textCheckPayload(video, review, reviewId, mode, settings, now), timestamp: now.getTime() });
}

/**
 * A cleared video's title, description or tags changed: the new text is checked, as a review of its
 * own, so the result of the full check and a person's decision stay as they are. The video stays
 * public meanwhile; only an NSFW or escalation hit pulls it back (§2). While the full check is still
 * reading the old text, the new one waits for it to end. Never throws.
 */
export async function queueEditCheck(env: ReviewScanEnv, videoId: string, now = new Date()): Promise<{ queued: boolean; why?: string }> {
	try {
		if (!env.MODERATION_QUEUE) return { queued: false, why: 'moderation queue not bound' };
		const settings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
		const mode = effectiveReviewMode(settings, env.VIDEO_REVIEW_ALLOWED);
		if (!scansInMode(mode)) return { queued: false, why: 'review is off' };
		let payload: VideoReviewScanPayload | null = null;
		await new R2Repository<ScannableVideo>(env.videos).updateObject(videoId, (video) => {
			payload = null;
			const { review } = video;
			if (!review) return false;
			if (review.status === 'checking') {
				// Not queued yet: the scan will read the new text
				if (!review.scanQueuedAt || review.editPending) return false;
				review.editPending = true;
				return true;
			}
			const pending = review.editPending;
			delete review.editPending;
			// Held or rejected: whoever decides sees the text as it is now
			if (!isReviewCleared(review)) return !!pending;
			payload = textCheckPayload(video, review, mode === 'shadow' ? crypto.randomUUID() : openEditCheck(review, now), mode, settings, now);
			return mode !== 'shadow' || !!pending;
		});
		if (!payload) return { queued: false, why: 'nothing to check now' };
		await env.MODERATION_QUEUE.send({ id: crypto.randomUUID(), type: MessageType.VideoReviewScan, payload, timestamp: now.getTime() });
		return { queued: true };
	} catch (error) {
		logger.error('[Review] Could not queue the check of an edited text', { videoId, error: error instanceof Error ? error.message : String(error) });
		return { queued: false, why: 'error' };
	}
}

/**
 * Queue the scan for the video's current review (or, in shadow mode, a recorded-only one).
 * `force` re-queues even when this review was already scanned (resubmit uses a new review id).
 * `recordedAs`: only that recorded result is checked again, under its own id.
 * `chain`: the caller wrote the record just before (R2Repository.updateObject).
 */
export async function queueReviewScan(
	env: ReviewScanEnv,
	videoId: string,
	opts: { trigger: ScanTrigger; manifestKey?: string; force?: boolean; recordedAs?: string; now?: Date; chain?: WriteChain },
): Promise<{ queued: boolean; why?: string }> {
	try {
		if (!env.MODERATION_QUEUE) return { queued: false, why: 'moderation queue not bound' };
		const settings: VideoReviewSettings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
		const mode = effectiveReviewMode(settings, env.VIDEO_REVIEW_ALLOWED);
		if (!scansInMode(mode)) return { queued: false, why: 'review is off' };
		const now = opts.now ?? new Date();
		let payload: VideoReviewScanPayload | null = null;
		let why: string | undefined;
		await new R2Repository<ScannableVideo>(env.videos).updateObject(videoId, (video) => {
			payload = null;
			why = undefined;
			let reviewId: string;
			let timing: VideoReviewScanPayload['timing'];
			if (opts.recordedAs && (mode !== 'shadow' || video.review || video.csamTakedown || video.reviewShadow?.reviewId !== opts.recordedAs)) {
				why = 'not current';
				return false;
			}
			if (video.review) {
				if (video.review.scanQueuedAt && !opts.force) {
					why = 'already queued';
					return false;
				}
				reviewId = video.review.reviewId;
				timing = video.review.timing;
				video.review.scanQueuedAt = now.toISOString();
				if (opts.manifestKey) video.review.manifestKey = opts.manifestKey;
			} else if (mode === 'shadow') {
				if (video.reviewShadow && !opts.force) {
					why = 'already queued';
					return false;
				}
				reviewId = opts.recordedAs ?? crypto.randomUUID();
				timing = 'pre';
				video.reviewShadow = { reviewId, queuedAt: now.toISOString() };
			} else {
				// Enforce mode but never gated (uploaded before review was on): checked as a
				// trusted-style post-hoc review that only NSFW can pull back
				reviewId = crypto.randomUUID();
				timing = 'post';
				video.review = { status: 'post_review', reviewId, timing, since: now.toISOString(), scanQueuedAt: now.toISOString() };
			}
			payload = {
				videoId,
				reviewId,
				channelId: video.channelId ?? undefined,
				ownerId: video.userId,
				timing,
				mode,
				metadataText: videoScanText(video),
				about: videoScanAbout(video),
				...(video.thumbnailUrl ? { thumbnail: { url: video.thumbnailUrl } } : {}),
				...(opts.manifestKey ?? video.review?.manifestKey ? { manifestKey: opts.manifestKey ?? video.review?.manifestKey } : {}),
				trigger: opts.trigger,
				settings,
				queuedAt: now.toISOString(),
			};
			return true;
		}, { chain: opts.chain });
		if (!payload) return { queued: false, why: why ?? 'video not found' };
		await env.MODERATION_QUEUE.send({ id: crypto.randomUUID(), type: MessageType.VideoReviewScan, payload, timestamp: now.getTime() });
		logger.debug('[Review] Scan queued', { videoId, trigger: opts.trigger, mode, partial: !(payload as VideoReviewScanPayload).manifestKey });
		return { queued: true };
	} catch (error) {
		logger.error('[Review] Could not queue the scan; an enforce-mode video stays held', { videoId, trigger: opts.trigger, error: error instanceof Error ? error.message : String(error) });
		return { queued: false, why: 'error' };
	}
}
