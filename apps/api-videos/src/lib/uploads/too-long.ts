/**
 * A video longer than its owner's plan allows (#1429), found from the file itself: Bunny's reported
 * length (processing/loop.ts) or the transcoder's probe (`too_long`, media/r2-delivery.ts). The upload
 * gate only sees what the client says, so this is where the limit holds.
 *
 * The video fails with processingIssue code `too_long` (Studio and the admin's troubleshooting say
 * "longer than your plan allows"), Bunny's copy is deleted through the Bunny delete queue, the upload
 * session goes back to the tier holder, and the uploader is told like any other failed upload.
 * A published video is never refused, and a refusal already made is not made again.
 */
import { TOO_LONG_REASON } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { logger } from '../logger';
import { bunnyRef } from '../media/providers/bunny';
import { enqueueBunnyDelete } from './bunnyDelete';
import { refundUploadSession } from '../../middleware/upload-limits';
import { isStoppedUpload, uploadSubjectOf, type UploadLifecycleEnv } from './lifecycle';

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
	const saved = await new R2Repository<TooLongVideo>(env.videos).updateObject(videoId, (video) => {
		refused = null;
		if (isStoppedUpload(video) || video.uploadStatus === 'ready') return false;
		if (video.uploadStatus === 'failed' && video.processingIssue?.code === 'too_long') return false;
		video.uploadStatus = 'failed';
		video.processingIssue = { kind: 'encode_failed', reason: TOO_LONG_REASON, at: now.toISOString(), code: 'too_long' };
		const bunny = video.media?.providers.bunny;
		if (bunny) Object.assign(bunny, { status: 'failed', error: 'too_long' });
		video.dateModified = now.toISOString();
		refused = video;
		return true;
	});
	if (!saved || !refused) return false;
	const video = refused as TooLongVideo & { id?: string };
	logger.info('[Uploads] Video refused: longer than the plan allows', { videoId, where: opts.where, seconds: opts.seconds ?? null, maxSeconds: opts.maxSeconds ?? null });

	// Bunny's copy goes (the same queue as every other Bunny delete); our original stays for its retention
	const guid = bunnyRef({ ...(video as object), id: videoId } as never);
	if (guid) await enqueueBunnyDelete(env.PROCESSING_CHECK_QUEUE as never, guid, 'too-long', now);
	// The session goes back to the tier holder it was counted against
	await refundUploadSession(env.SEARCH_DB, await uploadSubjectOf(env, video), video.dateCreated, { source: 'sweep', nowMs: now.getTime() }).catch((error) =>
		logger.error('[Uploads] Upload session refund failed', { videoId, error: error instanceof Error ? error.message : String(error) }),
	);
	// The uploader is told, as for any failed upload
	const { announceAndRecordProcessingResult } = await import('../notification-events');
	await announceAndRecordProcessingResult(env as never, { ...(saved as object), id: videoId } as never, 'failed').catch((error) =>
		logger.warn('[Uploads] Could not announce the refused video', { videoId, error: error instanceof Error ? error.message : String(error) }),
	);
	return true;
}
