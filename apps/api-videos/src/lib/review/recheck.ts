/**
 * Run a review's automated check again (admin-api "Check again"; docs/specs/VIDEO-REVIEW.md §3).
 *
 * For a check that stopped half way (the item is still `checking`) and one that ended without a result
 * (held as `check_failed`). The review keeps its id, so a stopped check goes on from its saved steps.
 *
 * Never on a review a person has decided, and never beside a check that is still going. Nothing is
 * approved here: an item held for a person goes back to `checking`, which only a finished check or a
 * person ends; one that is public stays as it is, and the result may only pull it back.
 *
 * The newest check of an edited text (`review.edit`) is a review of its own: it runs again as text, whatever
 * was decided on the item itself, and the item stays as it is.
 */
import {
	effectiveReviewMode,
	readVideoReviewSettings,
	type AudioTrack,
	type ReviewSettingsBucket,
	type VideoObject,
	type VideoReviewSettings,
	type VideoReviewState,
} from '@al-ummah/shared-types';
import R2Repository, { NonVideoRepository } from '../r2Repo';
import { logger } from '../logger';
import { streamKey } from '../live/streams';
import { queueAudioTrackScan, type AudioTrackReviewEnv } from './audio-track';
import { queueLiveReviewScan, type LiveReviewEnv, type ReviewedStream } from './live';
import { queueReviewScan, requeueTextCheck, type ReviewScanEnv } from './scan';

export type RecheckEnv = ReviewScanEnv & { MEDIA_PRIVATE?: { head(key: string): Promise<{ uploaded?: Date } | null> } };
export type RecheckSubject = { kind: 'video'; id: string } | { kind: 'livestream'; id: string } | { kind: 'audio_track'; id: string; trackId: string };
/** Codes: admin-web says them in words. An item under a takedown answers like one with another review. */
export type RecheckRefusal = 'not_found' | 'not_current' | 'decided' | 'still_going' | 'other_reason' | 'review_off' | 'not_queued';
export type RecheckResult = { queued: true } | { queued: false; status: 404 | 409 | 503; why: RecheckRefusal };

export interface RecheckRequest {
	reviewId: string;
	/** The check has stored a result (`check_failed`), so it is over */
	finished?: boolean;
	/** The review was of an edited title only */
	textOnly?: boolean;
}

/** A check without saved steps is over well before this */
const CHECK_MAY_TAKE_MS = 60 * 60_000;
/** Longer than a run (15 minutes) and the wait before the next: a check that goes on saves its steps more often */
const STEPS_FRESH_MS = 30 * 60_000;

const GOING = { status: 409, why: 'still_going' } as const;
type Refusal = { status: 404 | 409; why: RecheckRefusal };
type Item = { csamTakedown?: unknown };

/** The check of an edited text, when that is what is asked about and it does not hold the item itself. */
const editAsked = (review: VideoReviewState | undefined, reviewId: string) => (review && review.reviewId !== reviewId && review.edit?.reviewId === reviewId ? review.edit : null);

/** Why this review is not checked again; null when it may be. */
export function recheckRefusal(item: Item, review: VideoReviewState | undefined, req: RecheckRequest, now: number): Refusal | null {
	const edit = item.csamTakedown ? null : editAsked(review, req.reviewId);
	if (edit) return !req.finished && now - Date.parse(edit.queuedAt) < CHECK_MAY_TAKE_MS ? GOING : null;
	if (item.csamTakedown || !review || review.reviewId !== req.reviewId) return { status: 409, why: 'not_current' };
	if (review.decidedAt) return { status: 409, why: 'decided' };
	if (review.status === 'in_review') {
		if (review.holdCause && review.holdCause !== 'check_failed') return { status: 409, why: 'other_reason' };
	} else if (!['checking', 'post_review', 'approved'].includes(review.status)) {
		return { status: 409, why: 'decided' };
	}
	const queuedAt = Date.parse(review.scanQueuedAt ?? review.since);
	if ((!req.finished || review.status === 'checking') && now - queuedAt < CHECK_MAY_TAKE_MS) return GOING;
	return null;
}

/** The item's record, whichever kind it is. */
function recordOf(env: RecheckEnv, subject: RecheckSubject) {
	const pick = (item: unknown): VideoReviewState | undefined =>
		subject.kind === 'audio_track' ? trackOf(item as VideoObject, subject.trackId)?.review : (item as { review?: VideoReviewState }).review;
	const update = (mutate: (item: Item, review: VideoReviewState | undefined) => boolean): Promise<unknown> =>
		subject.kind === 'livestream'
			? new NonVideoRepository<ReviewedStream>(env.videos).updateObject(streamKey(subject.id), (item) => mutate(item as Item, pick(item)))
			: new R2Repository<VideoObject>(env.videos).updateObject(subject.id, (item) => mutate(item as Item, pick(item)));
	return { update };
}

const trackOf = (video: VideoObject, trackId: string): AudioTrack | undefined => ((video as { audioTracks?: AudioTrack[] }).audioTracks ?? []).find((t) => t.id === trackId);

/** A check that takes many runs keeps its steps next to the manifest (processor, review/progress.ts). */
async function savesSteps(env: RecheckEnv, review: VideoReviewState, now: number): Promise<boolean> {
	if (!review.manifestKey || !env.MEDIA_PRIVATE) return false;
	const folder = review.manifestKey.slice(0, review.manifestKey.lastIndexOf('/') + 1);
	const saved = await env.MEDIA_PRIVATE.head(`${folder}progress-${review.reviewId}.json`);
	return !!saved?.uploaded && now - saved.uploaded.getTime() < STEPS_FRESH_MS;
}

async function queueCheck(env: RecheckEnv, subject: RecheckSubject, saved: unknown, review: VideoReviewState, reviewId: string, mode: 'enforce' | 'enforce_nsfw', settings: VideoReviewSettings, textOnly: boolean, now: Date): Promise<{ queued: boolean; why?: string }> {
	const { manifestKey } = review;
	if (subject.kind === 'livestream') return queueLiveReviewScan(env as LiveReviewEnv, subject.id, { reviewId, manifestKey, now });
	const video = saved as VideoObject & { audioTracks?: AudioTrack[] };
	if (subject.kind === 'video') {
		if (!textOnly) return queueReviewScan(env, subject.id, { trigger: 'upload', force: true, now });
		await requeueTextCheck(env, video as never, review, reviewId, mode, settings, now);
		return { queued: true };
	}
	return queueAudioTrackScan(env as unknown as AudioTrackReviewEnv, video, trackOf(video, subject.trackId)!, { reviewId, mode, now, ...(textOnly ? { trigger: 'metadata_edit', again: true } : { trigger: 'upload', manifestKey }) });
}

export async function recheckReview(env: RecheckEnv, subject: RecheckSubject, req: RecheckRequest, now = new Date()): Promise<RecheckResult> {
	const settings = await readVideoReviewSettings(env.global_settings as ReviewSettingsBucket | undefined);
	const mode = effectiveReviewMode(settings, env.VIDEO_REVIEW_ALLOWED);
	// A check that only records would never end what is `checking`
	if (mode !== 'enforce' && mode !== 'enforce_nsfw') return { queued: false, status: 409, why: 'review_off' };
	if (!env.MODERATION_QUEUE) return { queued: false, status: 503, why: 'not_queued' };

	const record = recordOf(env, subject);
	const at = now.getTime();
	let refusal: Refusal | null = null;
	let before: VideoReviewState | null = null;
	const found = await record.update((item, review) => {
		refusal = recheckRefusal(item, review, req, at);
		before = refusal ? null : structuredClone(review!);
		return false;
	});
	if (!found) return { queued: false, status: 404, why: 'not_found' };
	if (refusal) return { queued: false, ...(refusal as Refusal) };
	if (!editAsked(before!, req.reviewId) && (await savesSteps(env, before!, at))) return { queued: false, ...GOING };

	let taken: VideoReviewState | null = null;
	const saved = await record.update((item, review) => {
		taken = null;
		refusal = recheckRefusal(item, review, req, at);
		if (refusal) return false;
		before = structuredClone(review!);
		const edit = editAsked(review, req.reviewId);
		if (!edit && review!.status === 'in_review') {
			Object.assign(review!, { status: 'checking', since: now.toISOString(), etaAt: new Date(at + settings.etaMinutes * 60_000).toISOString() });
			delete review!.holdCause;
			delete review!.previousStatus;
		}
		// From here a second request finds a check that is going
		if (edit) edit.queuedAt = now.toISOString();
		else review!.scanQueuedAt = now.toISOString();
		taken = structuredClone(review!);
		return true;
	});
	if (refusal) return { queued: false, ...(refusal as Refusal) };
	if (!saved || !taken) return { queued: false, status: 404, why: 'not_found' };

	const review = taken as VideoReviewState;
	const edited = !!editAsked(review, req.reviewId);
	const textOnly = edited || (!!req.textOnly && (review.status === 'post_review' || review.status === 'approved'));
	const result = await queueCheck(env, subject, saved, review, req.reviewId, mode, settings, textOnly, now).catch((error: unknown) => {
		logger.error('[Review] Could not queue the check again', { subject: subject.kind, id: subject.id, reviewId: req.reviewId, error: error instanceof Error ? error.message : String(error) });
		return { queued: false };
	});
	if (result.queued) {
		logger.info('[Review] Check queued again by an admin', { subject: subject.kind, id: subject.id, reviewId: req.reviewId, was: before!.status });
		return { queued: true };
	}
	// Nothing runs: back to a person, as it was, unless somebody has decided in between
	await record.update((_item, current) => {
		if (edited) {
			if (current?.edit?.reviewId !== req.reviewId) return false;
			current.edit.queuedAt = before!.edit!.queuedAt;
			return true;
		}
		if (!current || current.reviewId !== req.reviewId || current.decidedAt || current.status !== review.status) return false;
		for (const key of Object.keys(current)) delete (current as unknown as Record<string, unknown>)[key];
		Object.assign(current, before);
		return true;
	});
	return { queued: false, status: 503, why: 'not_queued' };
}
