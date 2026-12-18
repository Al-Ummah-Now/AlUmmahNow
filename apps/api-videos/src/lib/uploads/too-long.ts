/**
 * A video longer than its owner's plan allows (#1429), found from the file itself: Bunny's reported
 * length (processing/loop.ts) or the transcoder's probe (`too_long`, media/r2-delivery.ts). The upload
 * gate only sees what the client says, so this is where the limit holds.
 *
 * The video fails with processingIssue code `too_long` (Studio and the admin's troubleshooting say
 * "longer than your plan allows"), Bunny's copy is deleted through the Bunny delete queue, the upload
 * session goes back to the tier holder, and the uploader is told like any other failed upload.
 * A published video is never refused, and a refusal already made is not made again.
 *
 * Once per video, durably on the record: the session is given back once (`uploadRefundedAt`, shared with
 * the other refund paths in lifecycle.ts) and never when it was not counted (an admin's import, a free
 * import); the uploader is told once (`tooLongRefusedAt`). A Processing retry that is refused again fails
 * the video again, quietly. No upload step reopens a refused video (source-changed.ts isUploadClosed).
 */
import { TOO_LONG_REASON } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { bunnyRef } from '../media/providers/bunny';
import { enqueueBunnyDelete } from './bunnyDelete';
import { refundUploadSession } from '../../middleware/upload-limits';
import { claimSessionRefund, isStoppedUpload, uploadSubjectOf, type UploadLifecycleEnv } from './lifecycle';

type TooLongVideo = {
	userId: string;
	channelId: string;
	title?: string;
	uploadStatus?: string;
	dateCreated?: string;
	dateModified?: string;
	processingIssue?: { kind: string; reason: string; at: string; code?: string };
	media?: { providers: Record<string, { status?: string; error?: string } | undefined> };
	bunnyRemoved?: unknown;
	processingAnnounced?: string;
	/** The first refusal: later ones (a retry refused again) tell no one */
	tooLongRefusedAt?: string;
};

export type TooLongEnv = Pick<UploadLifecycleEnv, 'videos' | 'channels' | 'SEARCH_DB' | 'PROCESSING_CHECK_QUEUE'>;

/** Whether the video was refused now (false: published, gone, or refused before). */
export async function refuseTooLong(
	env: TooLongEnv,
	videoId: string,
	opts: { where: 'bunny' | 'r2'; seconds?: number | null; maxSeconds?: number | null; now?: Date },
): Promise<boolean> {
	const now = opts.now ?? new Date();
	let refused: TooLongVideo | null = null;
	let refund = false;
	let announce = false;
	const saved = await new R2Repository<TooLongVideo>(env.videos).updateObject(videoId, (video) => {
		refused = null;
		refund = false;
		announce = false;
		if (isStoppedUpload(video) || video.uploadStatus === 'ready') return false;
		if (video.processingIssue?.code === 'too_long') return false;
		const at = now.toISOString();
		video.uploadStatus = 'failed';
		video.processingIssue = { kind: 'encode_failed', reason: TOO_LONG_REASON, at, code: 'too_long' };
		const bunny = video.media?.providers.bunny;
		if (bunny) Object.assign(bunny, { status: 'failed', error: 'too_long' });
		video.dateModified = at;
		refund = claimSessionRefund(video, at);
		announce = !video.tooLongRefusedAt;
		video.tooLongRefusedAt ??= at;
		// Refused again after a retry: already told, and nothing else announces this failure
		if (!announce) video.processingAnnounced = 'failed';
		refused = video;
		return true;
	});
	if (!saved || !refused) return false;
	const video = refused as TooLongVideo & { id?: string };
	logger.info('[Uploads] Video refused: longer than the plan allows', { videoId, where: opts.where, seconds: opts.seconds ?? null, maxSeconds: opts.maxSeconds ?? null });

	// Bunny's copy goes (the same queue as every other Bunny delete; at the first refusal, a retry's has none left);
	// our original stays for its retention
	const guid = announce ? bunnyRef({ ...(video as object), id: videoId } as never) : null;
	if (guid) await enqueueBunnyDelete(env.PROCESSING_CHECK_QUEUE as never, guid, 'too-long', now);
	// The session goes back to the tier holder it was counted against (once; never one that was not counted)
	if (refund) {
		await refundUploadSession(env.SEARCH_DB, await uploadSubjectOf(env, video), video.dateCreated, { source: 'sweep', nowMs: now.getTime() }).catch((error) =>
			logger.error('[Uploads] Upload session refund failed', { videoId, error: error instanceof Error ? error.message : String(error) }),
		);
	}
	if (!announce) return true;
	// The uploader is told, as for any failed upload
	const { announceAndRecordProcessingResult } = await import('../notification-events');
	await announceAndRecordProcessingResult(env as never, { ...(saved as object), id: videoId } as never, 'failed').catch((error) =>
		logger.warn('[Uploads] Could not announce the refused video', { videoId, error: error instanceof Error ? error.message : String(error) }),
	);
	return true;
}
