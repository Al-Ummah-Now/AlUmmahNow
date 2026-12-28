/**
 * Per-video processing-check loop (2026-11-10 incident).
 *
 * queue → check Bunny → (not finished) queue again with a delay → … → done.
 *
 * Started when an upload completes (TUS proxy / upload-complete), by the
 * admin "Retry processing" action and by the safety-net sweep for any video
 * still processing without an active loop. The consumer (`handleProcessingCheckBatch`)
 * checks Bunny, applies the shared sync (sync.ts) through R2 writes that keep
 * the search index and ownership rows in step (withSearchSync), announces the
 * terminal transition (uploader notification + subscriber fan-out) exactly
 * like the uploader's status poll does, and stops on ready / failed /
 * needs-reupload / stalled.
 *
 * Idempotent: the record holds the active loop id (`processingCheck.loopId`);
 * a message from an older or superseded loop is acknowledged and dropped, and
 * a record that is already in the target state is not written again.
 */

import { z } from 'zod';
import { RecordId } from '../../validation/identifiers';
import { videoProviderRecords } from '../media/providers';
import { bunnyCopyRefused, isTooLongRefused, usableBunnyRef, waitsForBunny } from '../media/source-changed';
import type { VideoMediaProviders } from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { lengthLimitApplies, ownerUploadLimits } from '../uploads/owner-limits';
import { bunnyApi, bunnyLibraries, bunnyLibraryForVideo, type BunnyLibrariesEnv, type BunnyLibrary, type LibraryHints } from '../bunny/libraries';
import { isOwnershipComplete } from '../search/ownership';
import { bunnyFileToken, tokenExpiry } from '../bunny-signing';
import { placeVideoInCollection } from '../channelCollection';
import { announceAndRecordProcessingResult, pendingProcessingResult, ProcessingResult } from '../notification-events';
import { classifyVideoFormat, overDurationLimit, publishAdminLiveFor, type AdminLiveEnv, type VideoFormatInput } from '@al-ummah/shared-types';
import {
	applyPlan,
	bunnyPhase,
	BunnyVideoState,
	MAX_CHECK_ATTEMPTS,
	nextCheckDelaySeconds,
	planSync,
	SyncPlan,
	SyncableVideo,
} from './sync';

export const PROCESSING_CHECK_KIND = 'processing-check';

const ProcessingCheckBody = z.object({
	kind: z.literal(PROCESSING_CHECK_KIND),
	videoId: RecordId,
	loopId: RecordId,
	attempt: z.number().int().nonnegative(),
	startedAt: z.iso.datetime(),
	reason: z.string().max(256).optional(),
});

export type ProcessingCheckMessage = z.infer<typeof ProcessingCheckBody>;

interface SecretBinding {
	text?(): Promise<string>;
	get?(): Promise<string>;
}

export interface ProcessingEnv extends AdminLiveEnv {
	videos: R2Bucket;
	channels: R2Bucket;
	/** User collections (lib/channelCollection.ts) */
	profiles?: R2Bucket;
	global_settings?: R2Bucket;
	queue?: Queue;
	PROCESSING_CHECK_QUEUE?: Queue;
	'bunny-stream-key': SecretBinding | string;
	bunny_stream_library_id: SecretBinding | string;
	bunny_hostname?: string;
	/** CDN token auth (lib/bunny-signing.ts): the thumbnail check signs its URL */
	BUNNY_SIGN_URLS?: string;
	BUNNY_TOKEN_KEY?: SecretBinding | string;
	/** Legacy library (lib/bunny/libraries.ts) */
	BUNNY_LEGACY_LIBRARY_ID?: string;
	BUNNY_LEGACY_HOSTNAME?: string;
	BUNNY_LEGACY_STREAM_KEY?: SecretBinding | string;
	BUNNY_LEGACY_TOKEN_KEY?: SecretBinding | string;
	SEARCH_DB?: D1Database;
	NOTIFICATIONS_DB?: D1Database;
}

type LoopVideo = SyncableVideo & {
	userId?: string;
	channelId?: string;
	title?: string;
	isPublic?: boolean;
	dateModified?: string;
	processingAnnounced?: ProcessingResult;
	processingCheck?: {
		loopId: string;
		startedAt: string;
		attempt: number;
		lastCheckedAt?: string;
		nextCheckAt?: string;
		finishedAt?: string;
		outcome?: string;
		bunnyStatus?: number;
		bunnyProgress?: number;
		bunnyResolutions?: string | null;
		bunnyMissing?: boolean;
		restarts?: number;
	};
};

/** A loop whose next check is this late is considered dead (lost message). */
const STALE_LOOP_MS = 15 * 60 * 1000;
/** Sweep restarts of a dead loop before the video is flagged for an admin. */
export const MAX_SWEEP_RESTARTS = 3;

const BUNNY_API = 'https://video.bunnycdn.com';

/** The record's library hints: `hints` when the caller has the record, else the stored record (null when there is none). */
async function recordHints(env: ProcessingEnv, videoId: string, hints?: LibraryHints | null): Promise<LibraryHints | null> {
	if (hints !== undefined) return hints;
	if (!env.videos) return null;
	return (await new R2Repository<LoopVideo>(env.videos).getObject(videoId).catch(() => null)) ?? null;
}

/** The library a video lives in (lib/bunny/libraries.ts) */
async function libraryOf(env: ProcessingEnv, videoId: string, hints?: LibraryHints | null): Promise<BunnyLibrary> {
	return bunnyLibraryForVideo(env as BunnyLibrariesEnv, await recordHints(env, videoId, hints));
}

export async function getBunnyVideo(library: BunnyLibrary, videoId: string): Promise<BunnyVideoState | null> {
	const { libraryId, apiKey } = bunnyApi(library);
	const response = await fetch(`${BUNNY_API}/library/${encodeURIComponent(String(libraryId))}/videos/${encodeURIComponent(videoId)}`, {
		headers: { AccessKey: apiKey, accept: 'application/json' },
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`Bunny getVideo ${videoId} failed: HTTP ${response.status}`);
	return (await response.json()) as BunnyVideoState;
}

/**
 * Bunny's view of one video, in its own library; null when Bunny has no such
 * video (404). Without a record (an orphan) every library is asked, primary first.
 */
export async function fetchBunnyVideo(env: ProcessingEnv, videoId: string, hints?: LibraryHints | null): Promise<BunnyVideoState | null> {
	const record = await recordHints(env, videoId, hints);
	if (record) return getBunnyVideo(await bunnyLibraryForVideo(env as BunnyLibrariesEnv, record), videoId);
	for (const library of await bunnyLibraries(env as BunnyLibrariesEnv)) {
		if (!library.apiKey && !library.primary) continue;
		const found = await getBunnyVideo(library, videoId);
		if (found) return found;
	}
	return null;
}

/**
 * Does Bunny's auto thumbnail exist yet? HEAD on the video's library CDN,
 * signed with that library's token key when token authentication is on
 * (query-form file token, like API responses).
 * true / false (404 or 403), or undefined when the CDN could not be asked.
 */
export async function bunnyThumbnailExists(
	env: ProcessingEnv,
	videoId: string,
	fileName = 'thumbnail.jpg',
	hints?: LibraryHints | null,
): Promise<boolean | undefined> {
	try {
		const library = await libraryOf(env, videoId, hints);
		const host = library.host;
		if (!host) return undefined;
		const path = `/${videoId}/${fileName}`;
		let url = `https://${host}${path}`;
		if (library.tokenKey) {
			const expires = tokenExpiry();
			url += `?token=${await bunnyFileToken(library.tokenKey, path, expires)}&expires=${expires}`;
		}
		const response = await fetch(url, { method: 'HEAD' });
		if (response.ok) return true;
		if (response.status === 404 || response.status === 403) return false;
		return undefined;
	} catch (error) {
		logger.warn('[ProcessingSync] Thumbnail check failed', { videoId, error: error instanceof Error ? error.message : String(error) });
		return undefined;
	}
}

export interface SyncResult {
	videoId: string;
	found: boolean;
	dryRun: boolean;
	plan?: SyncPlan;
	bunny?: { status?: number; encodeProgress?: number; availableResolutions?: string | null; length?: number } | null;
	ours?: { uploadStatus?: string; availableResolutions?: string[]; playUrl?: string; thumbnailUrl?: string; processingIssue?: unknown };
	changed: boolean;
	error?: string;
}

/** The sync's answer for a video refused as too long: failed, nothing to change, the loop stops. */
function tooLongPlan(): SyncPlan {
	return { outcome: 'failed', phase: 'failed', patch: {}, unset: [], reason: 'too_long', terminalTransition: null };
}

function summary(video: LoopVideo) {
	return {
		uploadStatus: video.uploadStatus,
		availableResolutions: video.availableResolutions,
		playUrl: video.playUrl,
		thumbnailUrl: video.thumbnailUrl,
		processingIssue: video.processingIssue,
	};
}

/**
 * Bunny's copy state on a new-style record (media.providers.bunny), from the sync's phase, and
 * how many thumbnail frames Bunny made once it is ready (the Studio picker offers only those:
 * a 20 s short has 2, and asking for thumbnail_3..5 showed 404 frames).
 */
export function syncBunnyRefStatus(video: { media?: VideoMediaProviders }, plan: SyncPlan, now: Date, bunny?: BunnyVideoState | null): boolean {
	const ref = video.media?.providers.bunny;
	if (!ref) return false;
	const status = plan.phase === 'ready' || plan.phase === 'playable' ? 'ready' : plan.phase === 'failed' || plan.phase === 'missing' || (plan.outcome === 'failed' || plan.outcome === 'needs_reupload') ? 'failed' : plan.phase === 'encoding' ? 'processing' : 'pending';
	let changed = false;
	if (ref.status !== status) {
		ref.status = status;
		if (status === 'ready') ref.readyAt ??= now.toISOString();
		if (status === 'failed' && plan.reason) ref.error = plan.reason.slice(0, 300);
		changed = true;
	}
	const count = bunny?.thumbnailCount;
	// Only a finished encode's count is final (Bunny adds frames while it encodes)
	if (plan.phase === 'ready' && typeof count === 'number' && Number.isInteger(count) && count >= 0 && ref.thumbnailCount !== count) {
		ref.thumbnailCount = count;
		changed = true;
	}
	return changed;
}

/**
 * Re-read Bunny for one video and fix its record (the admin "Sync from Bunny"
 * action, the loop's check and the sweep all come here). `dryRun` returns the
 * plan without writing.
 */
export async function syncVideoFromBunny(
	env: ProcessingEnv,
	videoId: string,
	opts: { dryRun?: boolean; now?: Date; loopStartedAt?: string; bunny?: BunnyVideoState | null } = {},
): Promise<SyncResult> {
	const repo = new R2Repository<LoopVideo>(env.videos);
	const video = await repo.getObject(videoId);
	if (!video) return { videoId, found: false, dryRun: !!opts.dryRun, changed: false, error: 'Video not found' };
	// Refused for its length (uploads/too-long.ts): done, failed. What Bunny makes of the file does not bring it
	// back, and the check loop stops here (a retry clears the refusal first)
	if (isTooLongRefused(video)) return { videoId, found: true, dryRun: !!opts.dryRun, plan: tooLongPlan(), changed: false, ours: summary(video) };
	// The video's own library: a legacy-library video keeps its host
	const library = await bunnyLibraryForVideo(env as BunnyLibrariesEnv, video);
	const host = library.host;
	if (!host) return { videoId, found: true, dryRun: !!opts.dryRun, changed: false, error: 'bunny_hostname is not configured' };
	// Bunny's id of the video (new videos: the stored ref); none: Bunny holds no copy to sync from
	const bunnyId = usableBunnyRef(video);
	if (!bunnyId) return { videoId, found: true, dryRun: !!opts.dryRun, changed: false, error: 'Bunny holds no copy of this video' };

	const bunny = opts.bunny !== undefined ? opts.bunny : await fetchBunnyVideo(env, bunnyId, video);
	const now = opts.now ?? new Date();
	// Bunny measured the file: longer than the owner's plan allows (#1429) fails the video, a published one never
	if (!opts.dryRun && bunny && (bunny.length ?? 0) > 0 && lengthLimitApplies(video, 'upload')) {
		const limits = await ownerUploadLimits(env as never, video);
		if (overDurationLimit(bunny.length, limits)) {
			const { refuseTooLong } = await import('../uploads/too-long');
			const refused = await refuseTooLong(env as never, videoId, { where: 'bunny', seconds: Math.round(bunny.length), maxSeconds: limits?.maxDurationSeconds ?? null, now });
			// The record as refused (or as another writer left it): a refused video ends the loop, failed
			const after = (await repo.getObject(videoId)) ?? video;
			if (isTooLongRefused(after)) {
				return { videoId, found: true, dryRun: false, plan: tooLongPlan(), changed: refused, bunny: { status: bunny.status, encodeProgress: bunny.encodeProgress, availableResolutions: bunny.availableResolutions, length: bunny.length }, ours: summary(after) };
			}
		}
	}
	// The thumbnail is checked once the video plays (Bunny makes it from
	// thumbnailTime after the first resolution); custom thumbnails are ours
	const phase = bunnyPhase(bunny);
	const thumbnailExists =
		(phase === 'ready' || phase === 'playable') && video.thumbnailType !== 'custom'
			? await bunnyThumbnailExists(env, bunnyId, bunny?.thumbnailFileName || 'thumbnail.jpg', video)
			: undefined;
	// Another provider still coming or ready: a Bunny failure fails only Bunny's copy
	const otherCopy = videoProviderRecords(video as never).some((r) => r.provider !== 'bunny' && r.status !== 'failed');
	const syncOpts = { host, now, loopStartedAt: opts.loopStartedAt, thumbnailExists, bunnyId, otherCopy };
	const plan = planSync(video, bunny, syncOpts);
	const bunnyView = bunny
		? { status: bunny.status, encodeProgress: bunny.encodeProgress, availableResolutions: bunny.availableResolutions, length: bunny.length }
		: null;
	// The file came whole and Bunny lost it: it is sent again from our original, nobody uploads it twice
	if (!opts.dryRun && video.uploadStatus === 'processing' && (plan.outcome === 'needs_reupload' || phase === 'missing' || bunny?.status === 6)) {
		const { sendAgainFromOriginal } = await import('../uploads/bunny-lost');
		if (await sendAgainFromOriginal(env as never, videoId, bunnyId)) return { videoId, found: true, dryRun: false, bunny: bunnyView, ours: summary(video), changed: true };
	}
	const nothingToDo = Object.keys(plan.patch).length === 0 && plan.unset.length === 0;
	if (opts.dryRun || nothingToDo) {
		return { videoId, found: true, dryRun: !!opts.dryRun, plan, bunny: bunnyView, ours: summary(video), changed: false };
	}

	// Conditional write on the fresh record: re-plan against it so a concurrent
	// edit (title, visibility, views) is never overwritten.
	let transition: 'ready' | 'failed' | null = null;
	let refusedMeanwhile: unknown = null;
	const saved = await repo.updateObject(videoId, (fresh) => {
		// Refused meanwhile (source-changed.ts): what Bunny made of those bytes is not the video
		transition = null;
		refusedMeanwhile = isTooLongRefused(fresh) ? fresh : null;
		if (bunnyCopyRefused(fresh) || isTooLongRefused(fresh)) return false;
		// Bunny lost that upload meanwhile, or has the file under another id by now: this answer is about the lost one
		if (usableBunnyRef(fresh) !== bunnyId) return false;
		const freshPlan = planSync(fresh, bunny, syncOpts);
		transition = freshPlan.terminalTransition;
		const statusChanged = syncBunnyRefStatus(fresh as never, freshPlan, now, bunny);
		if (!applyPlan(fresh, freshPlan) && !statusChanged) return false;
		fresh.dateModified = now.toISOString();
		return true;
	});
	// Refused as too long while this sync ran: the loop ends on the refusal, not on Bunny's stale plan
	if (refusedMeanwhile) {
		return { videoId, found: true, dryRun: false, plan: tooLongPlan(), bunny: bunnyView, ours: summary(refusedMeanwhile as never), changed: false };
	}
	logger.debug('[ProcessingSync] Record synced from Bunny', {
		videoId,
		outcome: plan.outcome,
		bunnyStatus: bunny?.status,
		transition,
	});
	// Bunny's copy failed while another provider's was ready: that copy makes the video ready now
	if (saved && otherCopy && (saved as { media?: VideoMediaProviders }).media?.providers.bunny?.status === 'failed') {
		const { promoteR2Copy } = await import('../media/r2-delivery');
		await promoteR2Copy(env as never, videoId);
	}
	if (saved && transition) {
		// Same downstream path as the uploader's status poll: uploader
		// notification, subscriber fan-out (processor de-duplicates per video).
		await announceAndRecordProcessingResult(env as never, { ...saved, id: videoId }, transition);
		// R2 beside Bunny (epic #687): the transcode reads Bunny's encoded MP4, which exists now
		if (transition === 'ready') {
			const { requeueAfterBunnyReady } = await import('../media/r2-delivery');
			await requeueAfterBunnyReady(env as never, videoId);
		}
	}
	return { videoId, found: true, dryRun: false, plan, bunny: bunnyView, ours: summary(saved ?? video), changed: !!saved };
}

function queueOf(env: ProcessingEnv): Queue | undefined {
	return env.PROCESSING_CHECK_QUEUE;
}

/**
 * Start (or restart, with `force`) the check loop for a video. Without
 * `force` a loop that is alive (its next check is not overdue) is left alone,
 * so repeated upload-complete calls and sweeps start one loop per video.
 */
export async function startProcessingLoop(
	env: ProcessingEnv,
	videoId: string,
	opts: { reason: string; force?: boolean; now?: Date; initialDelaySeconds?: number; restarts?: number },
): Promise<{ started: boolean; loopId?: string; why?: string }> {
	const queue = queueOf(env);
	if (!queue) {
		logger.warn('[ProcessingLoop] PROCESSING_CHECK_QUEUE is not bound; loop not started', { videoId });
		return { started: false, why: 'queue not bound' };
	}
	const now = opts.now ?? new Date();
	const loopId = crypto.randomUUID();
	const delay = opts.initialDelaySeconds ?? nextCheckDelaySeconds(0);
	let why: string | undefined;
	const repo = new R2Repository<LoopVideo>(env.videos);
	const saved = await repo.updateObject(videoId, (fresh) => {
		why = undefined;
		// Checks Bunny's encode: a video Bunny holds no copy of is made ready by its R2 transcode
		if (!usableBunnyRef(fresh)) {
			why = 'Bunny holds no copy';
			return false;
		}
		const check = fresh.processingCheck;
		const nextAt = Date.parse(check?.nextCheckAt || '');
		const alive = check && !check.finishedAt && Number.isFinite(nextAt) && nextAt + STALE_LOOP_MS > now.getTime();
		if (alive && !opts.force) {
			why = 'loop already active';
			return false;
		}
		fresh.processingCheck = {
			loopId,
			startedAt: now.toISOString(),
			attempt: 0,
			nextCheckAt: new Date(now.getTime() + delay * 1000).toISOString(),
			...(opts.restarts ? { restarts: opts.restarts } : {}),
		};
		return true;
	});
	if (!saved) return { started: false, why: 'video not found' };
	if (why) return { started: false, why };
	const message: ProcessingCheckMessage = {
		kind: PROCESSING_CHECK_KIND,
		videoId,
		loopId,
		attempt: 0,
		startedAt: now.toISOString(),
		reason: opts.reason,
	};
	await queue.send(message, { delaySeconds: delay });
	logger.debug('[ProcessingLoop] Loop started', { videoId, loopId, reason: opts.reason, delay });
	await publishAdminLiveFor(env, 'uploads', underTakedown(saved), uploadLiveEvent(videoId, { uploadStatus: saved.uploadStatus, checking: true }));
	return { started: true, loopId };
}

/**
 * Encoded but still not classifiable as Short or video (Bunny gave no length
 * or size, no uploader choice): flag it for an admin (video-format-ops.ts).
 * Clears the flag once the video is classifiable.
 */
async function flagUnclassifiable(repo: R2Repository<LoopVideo>, videoId: string, now: Date): Promise<void> {
	await repo.updateObject(videoId, (fresh) => {
		const decision = classifyVideoFormat(fresh as VideoFormatInput);
		const record = fresh as { formatIssue?: unknown };
		if (decision.source !== 'unknown') {
			// Classifiable now (Bunny reported the size): an earlier flag is resolved
			if (!record.formatIssue) return false;
			delete record.formatIssue;
			return true;
		}
		if (record.formatIssue) return false;
		const missing = decision.missing ?? [];
		record.formatIssue = {
			reason: `Bunny reports no ${missing.join(' and ')} for this video; choose Short or video`,
			missing,
			at: now.toISOString(),
		};
		logger.warn('[ProcessingLoop] Encoded video cannot be classified as Short or video; flagged', { videoId, missing });
		return true;
	});
}

export type CheckDecision =
	| { kind: 'done'; outcome: string }
	| { kind: 'again'; delaySeconds: number; attempt: number }
	| { kind: 'drop'; why: string };

/** Pure: what the loop does after a check, given the sync outcome. */
export function decideNext(outcome: string, attempt: number): CheckDecision {
	// pending: not playable yet; playable: watchable, keep checking until Finished
	if (outcome !== 'pending' && outcome !== 'playable') return { kind: 'done', outcome };
	const next = attempt + 1;
	// Out of checks while it already plays: done (ready), nothing for an admin
	if (next >= MAX_CHECK_ATTEMPTS) return { kind: 'done', outcome: outcome === 'playable' ? 'ready' : 'attempts_exhausted' };
	return { kind: 'again', delaySeconds: nextCheckDelaySeconds(next), attempt: next };
}

/**
 * Bunny's checks stopped without a result (out of attempts, or the loop died too often). Another provider's copy
 * still coming: only Bunny's copy failed and that copy decides (r2-delivery.ts), made ready now when it already is.
 * Otherwise nothing more is coming: the video failed (stalled), its uploader is told, and it shows Failed, with
 * why, in Studio and the admin, never "Processing" for good. Pure decision in stallVideo (tested).
 */
export function stallVideo(fresh: LoopVideo, reason: string, at: string): 'stalled' | 'bunny_failed' | null {
	if (fresh.uploadStatus === 'ready' || fresh.processingIssue) return null;
	const bunny = (fresh as { media?: VideoMediaProviders }).media?.providers.bunny;
	const otherCopy = videoProviderRecords(fresh as never).some((r) => r.provider !== 'bunny' && r.status !== 'failed');
	if (otherCopy && bunny) {
		Object.assign(bunny, { status: 'failed', error: reason.slice(0, 300) });
		return 'bunny_failed';
	}
	fresh.processingIssue = { kind: 'stalled', reason, at };
	if (fresh.uploadStatus === 'processing' || fresh.uploadStatus === 'uploading' || fresh.uploadStatus === 'initiated') fresh.uploadStatus = 'failed';
	return 'stalled';
}

async function flagStalled(env: ProcessingEnv, videoId: string, reason: string, now: Date): Promise<void> {
	let outcome: ReturnType<typeof stallVideo> = null;
	let failed = false;
	const saved = await new R2Repository<LoopVideo>(env.videos).updateObject(videoId, (fresh) => {
		const before = fresh.uploadStatus;
		outcome = stallVideo(fresh, reason, now.toISOString());
		failed = outcome === 'stalled' && before !== 'failed' && fresh.uploadStatus === 'failed';
		if (!outcome) return false;
		fresh.dateModified = now.toISOString();
		return true;
	});
	if (!saved) return;
	if (outcome === 'bunny_failed') {
		const { promoteR2Copy } = await import('../media/r2-delivery');
		await promoteR2Copy(env as never, videoId);
	}
	if (failed) await announceAndRecordProcessingResult(env as never, { ...saved, id: videoId }, 'failed');
}

/** One check of one loop message. Throws on transient errors (the queue retries). */
export async function runProcessingCheck(env: ProcessingEnv, message: ProcessingCheckMessage, now = new Date()): Promise<CheckDecision> {
	const repo = new R2Repository<LoopVideo>(env.videos);
	const video = await repo.getObject(message.videoId);
	if (!video) return { kind: 'drop', why: 'video deleted' };
	if (video.processingCheck?.loopId !== message.loopId) return { kind: 'drop', why: 'superseded loop' };
	if (video.processingCheck?.finishedAt) return { kind: 'drop', why: 'loop already finished' };

	// A terminal status reached earlier (by this loop or the uploader's status
	// poll) whose announcement did not land: announce it now. A failure throws,
	// so the queue retries and finally dead-letters (admins are alerted).
	const unannounced = pendingProcessingResult(video);
	if (unannounced) await announceAndRecordProcessingResult(env as never, video, unannounced);

	// A check of an upload Bunny lost: the send starts a new loop once Bunny has the file (lib/uploads/bunny-send.ts)
	if (waitsForBunny(video)) return { kind: 'drop', why: 'Bunny gets the file again first' };

	// Bunny's id of the video (new videos: the stored GUID); syncVideoFromBunny ends the loop when Bunny holds no copy
	const loopBunnyId = usableBunnyRef(video);
	const bunny = loopBunnyId ? await fetchBunnyVideo(env, loopBunnyId, video) : null;
	// A video Bunny still has at the library root goes into its channel's (or
	// owner's) collection: the upload's collection step failed or was skipped
	if (bunny && !bunny.collectionId && env.channels) await placeVideoInCollection(env as never, video, bunny.collectionId);
	const result = await syncVideoFromBunny(env, message.videoId, { now, loopStartedAt: message.startedAt, bunny });
	const outcome = result.plan?.outcome ?? 'pending';
	if (outcome === 'ready') await flagUnclassifiable(repo, message.videoId, now);
	let decision = decideNext(outcome, message.attempt);
	if (decision.kind === 'done' && decision.outcome === 'attempts_exhausted' && result.plan?.phase === 'awaiting_upload' && video.uploadStatus !== 'processing') {
		// Nothing to check before the file is here; the sweep starts another loop
		decision = { kind: 'done', outcome: 'awaiting_upload' };
	}
	if (decision.kind === 'done' && decision.outcome === 'attempts_exhausted') {
		// Out of attempts while Bunny still is not done: flag it for admins.
		await flagStalled(env, message.videoId, `No result from Bunny after ${message.attempt + 1} checks`, now);
		decision = { kind: 'done', outcome: 'stalled' };
	}

	const checked = await repo.updateObject(message.videoId, (fresh) => {
		if (fresh.processingCheck?.loopId !== message.loopId) return false;
		fresh.processingCheck = {
			...fresh.processingCheck,
			attempt: message.attempt + 1,
			lastCheckedAt: now.toISOString(),
			bunnyStatus: bunny?.status,
			bunnyProgress: bunny?.encodeProgress,
			bunnyResolutions: bunny?.availableResolutions ?? undefined,
			bunnyMissing: loopBunnyId && bunny === null ? true : undefined,
			nextCheckAt: decision.kind === 'again' ? new Date(now.getTime() + decision.delaySeconds * 1000).toISOString() : undefined,
			finishedAt: decision.kind === 'done' ? now.toISOString() : undefined,
			outcome: decision.kind === 'done' ? decision.outcome : undefined,
		};
		return true;
	});
	// As the record is now (a takedown may have come during the check): on admin:restricted for super admins only
	const current = checked ?? (await repo.getObject(message.videoId));
	await publishAdminLiveFor(env, 'uploads', underTakedown(current), uploadLiveEvent(message.videoId, {
		uploadStatus: result.ours?.uploadStatus,
		encodeProgress: bunny?.encodeProgress,
		outcome: decision.kind === 'done' ? decision.outcome : outcome,
		issue: (result.ours?.processingIssue as { kind?: string } | undefined)?.kind ?? (decision.kind === 'done' && decision.outcome === 'stalled' ? 'stalled' : undefined),
		checking: decision.kind === 'again',
	}));
	return decision;
}

/** Only super admins see a video under a takedown: its live events go on admin:restricted. */
const underTakedown = (video: unknown): boolean => !!(video as { csamTakedown?: unknown } | null)?.csamTakedown;

/** The admin:uploads live event of a processing step (docs/admin/LIVE_OPS.md): a hint, pages refetch. */
export function uploadLiveEvent(
	videoId: string,
	s: { uploadStatus?: string; encodeProgress?: number; outcome?: string; issue?: string; checking?: boolean },
) {
	return {
		kind: 'upload',
		key: `upload:${videoId}`,
		videoId,
		...(s.uploadStatus ? { status: s.uploadStatus } : {}),
		...(typeof s.encodeProgress === 'number' ? { encodeProgress: s.encodeProgress } : {}),
		...(s.outcome ? { outcome: s.outcome } : {}),
		...(s.issue ? { issue: s.issue } : {}),
		...(s.checking !== undefined ? { checking: s.checking } : {}),
	};
}

interface QueueMessageLike<T> {
	body: T;
	attempts: number;
	ack(): void;
	retry(options?: { delaySeconds?: number }): void;
}

/** Queue consumer for PROCESSING_CHECK_QUEUE. */
export async function handleProcessingCheckBatch(
	batch: { messages: readonly QueueMessageLike<unknown>[] },
	env: ProcessingEnv,
): Promise<void> {
	for (const msg of batch.messages) {
		const parsed = ProcessingCheckBody.safeParse(msg.body);
		if (!parsed.success) {
			logger.error('[ProcessingLoop] Malformed message dropped');
			msg.ack();
			continue;
		}
		const body = parsed.data;
		try {
			const decision = await runProcessingCheck(env, body);
			if (decision.kind === 'again') {
				await queueOf(env)!.send({ ...body, attempt: decision.attempt } satisfies ProcessingCheckMessage, {
					delaySeconds: decision.delaySeconds,
				});
			}
			logger.info('[ProcessingLoop] Check done', { videoId: body.videoId, attempt: body.attempt, decision });
			msg.ack();
		} catch (error) {
			// Transient (Bunny / R2 hiccup): the queue retries with backoff, then dead-letters.
			const delaySeconds = Math.min(300, 30 * 2 ** Math.max(0, msg.attempts - 1));
			logger.warn('[ProcessingLoop] Check failed; retrying', {
				videoId: body.videoId,
				attempts: msg.attempts,
				delaySeconds,
				error: error instanceof Error ? error.message : String(error),
			});
			msg.retry({ delaySeconds });
		}
	}
}

export const SWEEP_STATE_KEY = 'ops/processing-reconciler.json';

export interface SweepStats {
	lastRunAt: string;
	scanned: number;
	notReady: number;
	loopsStarted: number;
	alreadyActive: number;
	flagged: { needsReupload: number; stalled: number; failed: number };
	errors: number;
	durationMs: number;
	/** Where the candidates came from: the ownership index or an R2 scan */
	source?: 'index' | 'scan';
	/**
	 * Where the next run continues (a run reads at most SWEEP_MAX_OBJECTS
	 * objects): the last video id of the index walk, or the R2 cursor of the scan.
	 */
	resume?: { after?: string; scanCursor?: string };
	/** True when this run reached the end of the not-ready videos (the next starts over). */
	wrapped?: boolean;
	/** Uploads only R2 holds whose transcode was never queued: queued now, or failed after LOST_JOB_GIVE_UP_MS (r2-delivery.ts) */
	lostTranscodes?: { queued: number; failed: number };
}

/** Objects one sweep run reads at most, however many videos are not ready (SCALABILITY item 5). */
export const SWEEP_MAX_OBJECTS = 400;
/** Failed uploads counted for the health view at most (an index range, not a load). */
const SWEEP_FAILED_COUNT_CAP = 10_000;
/** Keys one scan run lists at most while the index is unavailable. */
const SWEEP_SCAN_KEYS = 1000;

/**
 * Safety net (cron): start a loop for every video still uploading/processing
 * that has none (e.g. uploads from before the loop existed, or a lost
 * message). Capped per run; records the run for the admin health view.
 */
const NOT_READY = ['initiated', 'uploading', 'processing'];

async function loadVideos(env: ProcessingEnv, keys: string[]): Promise<LoopVideo[]> {
	const out: LoopVideo[] = [];
	for (let i = 0; i < keys.length; i += 25) {
		const batch = await Promise.all(
			keys.slice(i, i + 25).map(async (key) => {
				try {
					return (await (await env.videos.get(key))?.json<LoopVideo>()) ?? null;
				} catch {
					return null;
				}
			}),
		);
		for (const v of batch) if (v?.id) out.push(v);
	}
	return out;
}

/**
 * Records one run looks at, at most SWEEP_MAX_OBJECTS. From the ownership
 * index when it is complete: the not-ready videos in id order after where the
 * last run stopped (index (kind, upload_status, id), migration 0070), wrapping
 * around at the end; failed uploads are counted in SQL, not loaded. Otherwise
 * one bounded slice of the bucket, continuing from the last run's R2 cursor.
 * Both used to read everything every 10 minutes: every failed upload ever, or
 * the whole bucket.
 */
async function sweepCandidates(env: ProcessingEnv, previous: SweepStats | null): Promise<{ videos: LoopVideo[]; scanned: number; source: 'index' | 'scan'; failed?: number; resume: SweepStats['resume']; wrapped: boolean }> {
	const db = env.SEARCH_DB;
	if (db) {
		try {
			if (await isOwnershipComplete(db as never, 'video')) {
				const after = previous?.source === 'index' ? previous.resume?.after ?? '' : '';
				// One seek of (kind, upload_status, id) per status, merged here: with IN (...) and
				// ORDER BY id the planner walks the primary key instead, reading every ready video
				// after the cursor to find the few that are not (~100k rows a run at 100k videos)
				const sql = NOT_READY.map(
					() => `SELECT * FROM (SELECT id FROM content_ownership WHERE kind = 'video' AND upload_status = ? AND id > ? ORDER BY id LIMIT ?)`,
				).join(' UNION ALL ');
				const page = await db
					.prepare(sql)
					.bind(...NOT_READY.flatMap((status) => [status, after, SWEEP_MAX_OBJECTS + 1]))
					.all<{ id: string }>();
				const rows = (page.results ?? []).map((r) => r.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, SWEEP_MAX_OBJECTS + 1);
				const ids = rows.slice(0, SWEEP_MAX_OBJECTS);
				const wrapped = rows.length <= SWEEP_MAX_OBJECTS;
				const failed = await db
					.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM content_ownership WHERE kind = 'video' AND upload_status = 'failed' LIMIT ?)`)
					.bind(SWEEP_FAILED_COUNT_CAP)
					.first<{ n: number }>();
				return {
					videos: await loadVideos(env, ids),
					scanned: ids.length,
					source: 'index',
					failed: Number(failed?.n ?? 0),
					resume: wrapped ? {} : { after: ids[ids.length - 1] },
					wrapped,
				};
			}
		} catch (error) {
			logger.warn('[ProcessingSweep] Index query failed; scanning R2', { error: error instanceof Error ? error.message : String(error) });
		}
	}
	const keys: string[] = [];
	let cursor: string | undefined = previous?.source === 'scan' ? previous.resume?.scanCursor : undefined;
	let listed = 0;
	do {
		// Never list more keys than the run can still read, so the cursor is always after every key read
		const page = await env.videos.list({ cursor, limit: Math.min(SWEEP_MAX_OBJECTS - keys.length, SWEEP_SCAN_KEYS - listed) });
		listed += page.objects.length;
		cursor = page.truncated ? page.cursor : undefined;
		for (const object of page.objects) if (!object.key.includes('/') && !object.key.includes(':')) keys.push(object.key);
	} while (cursor && listed < SWEEP_SCAN_KEYS && keys.length < SWEEP_MAX_OBJECTS);
	return {
		videos: await loadVideos(env, keys),
		scanned: keys.length,
		source: 'scan',
		resume: cursor ? { scanCursor: cursor } : {},
		wrapped: !cursor,
	};
}

export async function sweepProcessingVideos(env: ProcessingEnv, opts: { now?: Date; maxStarts?: number; minAgeMs?: number; ctx?: ExecutionContext } = {}): Promise<SweepStats> {
	const started = Date.now();
	const now = opts.now ?? new Date();
	const maxStarts = opts.maxStarts ?? 50;
	// Upload complete starts a loop itself; the sweep only catches gaps (uploads
	// finished before a deploy, lost messages), so it need not wait long
	const minAge = opts.minAgeMs ?? 2 * 60 * 1000;
	const stats: SweepStats = {
		lastRunAt: now.toISOString(),
		scanned: 0,
		notReady: 0,
		loopsStarted: 0,
		alreadyActive: 0,
		flagged: { needsReupload: 0, stalled: 0, failed: 0 },
		errors: 0,
		durationMs: 0,
		lostTranscodes: { queued: 0, failed: 0 },
	};
	const candidates = await sweepCandidates(env, await readSweepStats(env));
	stats.scanned = candidates.scanned;
	stats.source = candidates.source;
	stats.resume = candidates.resume;
	stats.wrapped = candidates.wrapped;
	if (candidates.failed !== undefined) stats.flagged.failed = candidates.failed;
	{
		for (const video of candidates.videos) {
			// Abandoned by the upload reaper (lib/uploads/reaper.ts): gone, not stuck
			if ((video as { abandoned?: unknown }).abandoned) continue;
			if (video.processingIssue?.kind === 'needs_reupload') stats.flagged.needsReupload++;
			else if (video.processingIssue?.kind === 'stalled') stats.flagged.stalled++;
			else if (video.uploadStatus === 'failed' && candidates.failed === undefined) stats.flagged.failed++;
			const status = video.uploadStatus;
			if (status !== 'processing' && status !== 'uploading' && status !== 'initiated') continue;
			stats.notReady++;
			if (video.processingIssue) continue; // flagged: an admin decides
			// Its bytes still arrive or are waited for: nothing to process (lib/uploads/lifecycle.ts sweepStalledUploads completes it)
			if (status !== 'processing' && (video as { tusUpload?: unknown }).tusUpload) continue;
			if (now.getTime() - (Date.parse(video.dateCreated || '') || 0) < minAge) continue;
			if (stats.loopsStarted >= maxStarts) continue;
			// Bunny gets the file from our storage first: the send is queued if it never was
			const wait = waitsForBunny(video);
			if (wait) {
				try {
					const { startBunnySend } = await import('../uploads/bunny-lost');
					await startBunnySend(env as never, video.id, wait);
					stats.alreadyActive++;
				} catch (error) {
					stats.errors++;
					logger.error('[ProcessingSweep] Could not queue the send to Bunny', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
				}
				continue;
			}
			// Bunny holds no copy: R2's transcode makes it ready. One never queued (a lost job) is queued now, or failed
			if (!usableBunnyRef(video)) {
				const { recoverLostTranscode } = await import('../media/r2-delivery');
				const lost = await recoverLostTranscode(env as never, video as never, now.getTime(), opts.ctx as never);
				if (lost === 'queued') stats.lostTranscodes!.queued++;
				if (lost === 'failed') {
					stats.lostTranscodes!.failed++;
					stats.flagged.stalled++;
				}
				continue;
			}
			try {
				// A loop that died (its messages dead-lettered) is restarted a few
				// times; then the video is flagged for an admin instead.
				const check = video.processingCheck;
				const died = check && !check.finishedAt && now.getTime() - (Date.parse(check.nextCheckAt || '') || 0) > STALE_LOOP_MS;
				if (died && (check.restarts ?? 0) >= MAX_SWEEP_RESTARTS) {
					await flagStalled(env, video.id, `The processing check failed ${MAX_SWEEP_RESTARTS + 1} times (see dead letters)`, now);
					stats.flagged.stalled++;
					continue;
				}
				const result = await startProcessingLoop(env, video.id, { reason: 'sweep', now, initialDelaySeconds: 0, restarts: died ? (check.restarts ?? 0) + 1 : 0 });
				if (result.started) stats.loopsStarted++;
				else stats.alreadyActive++;
			} catch (error) {
				stats.errors++;
				logger.error('[ProcessingSweep] Could not start loop', { videoId: video.id, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
	stats.durationMs = Date.now() - started;
	if (env.global_settings) {
		try {
			await env.global_settings.put(SWEEP_STATE_KEY, JSON.stringify(stats), { httpMetadata: { contentType: 'application/json' } });
		} catch (error) {
			logger.warn('[ProcessingSweep] Could not store run stats', { error: error instanceof Error ? error.message : String(error) });
		}
	}
	logger.info('[ProcessingSweep] Run finished', { ...stats });
	return stats;
}

export async function readSweepStats(env: ProcessingEnv): Promise<SweepStats | null> {
	try {
		return ((await (await env.global_settings?.get(SWEEP_STATE_KEY))?.json<SweepStats>()) ?? null);
	} catch {
		return null;
	}
}
