import { can, isInternalVideoKey } from '@al-ummah/shared-types';
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { AuthenticatedRoute, AppContext } from '../../base';
import { ResponseError } from "../../lib/types";
import { addAuthToSchema } from "../../lib/openapi-auth";
import { rethrowBusy } from "../../lib/r2Repo";
import { flagNeedsReupload, isStoppedUpload } from "../../lib/uploads/lifecycle";
import { logger } from '../../lib/logger';
import { isTooLongRefused } from '../../lib/media/source-changed';
import { apiError } from '../../lib/api-error';
import { roleOnRecord, type AccessVideo } from '../../lib/channelAccess';

/** The record as stored now (null when it is gone). */
async function readVideo(bucket: R2Bucket, videoId: string): Promise<unknown> {
	const object = await bucket.get(videoId);
	return object ? object.json() : null;
}

/**
 * The uploader's browser gave up on an upload it cannot finish (after every
 * retry and re-authorisation). The video is flagged `needs_reupload`: the
 * uploader is notified and sees a Re-upload action, and admins see it in the
 * processing-health view. Idempotent; a finished video is never flagged.
 */
export class UploadFailedEndpoint extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ["Videos"],
		summary: "Report an upload that cannot finish",
		description: "Flags the caller's unfinished upload as needing a re-upload (uploader notification, Re-upload action, admin processing-health view). Idempotent. A finished video answers 409.",
		request: {
			params: z.object({
				videoId: Str({ description: "Video whose upload failed" }),
			}),
			body: {
				content: {
					"application/json": {
						schema: z.object({
							reason: z.string().max(500).optional().describe("What failed, shown to the uploader and admins"),
						}),
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Flagged (or already flagged)",
				content: { "application/json": { schema: z.object({ success: z.boolean(), result: z.object({ videoId: z.string(), status: z.string() }) }) } },
			},
			"403": { description: "Not the caller's video", content: { "application/json": { schema: ResponseError } } },
			"404": { description: "Video not found", content: { "application/json": { schema: ResponseError } } },
			"409": { description: "The upload already finished, or it was refused for good (its source changed)", content: { "application/json": { schema: ResponseError } } },
			"413": {
				description: "The video was refused as longer than this account's plan allows (code upload_too_large, problem video_too_long): upload a shorter version as a new video",
				content: { "application/json": { schema: ResponseError } },
			},
		},
	}, 'required');

	async handle(c: AppContext) {
		const userId = this.getUserId(c);
		const request = await this.getValidatedData<typeof this.schema>();
		const videoId = request.params.videoId;
		const reason = request.body?.reason?.trim() || 'The upload could not be completed. Upload the video file again.';
		try {
			// The owner of its channel now, or the member who uploaded it (their uploads are owned
			// by the channel owner, spec §8) while their role still uploads. Only
			// the uploading browser reports its own failure: another member
			// cannot flag someone else's upload.
			const object = isInternalVideoKey(videoId) ? null : await c.env.videos.get(videoId);
			const video = object ? ((await object.json()) as AccessVideo | null) : null;
			if (!video || isStoppedUpload(video)) return c.json({ success: false, error: 'Video not found' }, 404);
			const role = await roleOnRecord(c.env as never, video, userId);
			const isUploader = !!video.uploadedBy && video.uploadedBy === userId;
			if (role !== 'owner' && !(isUploader && can(role, 'video.upload'))) {
				return c.json({ success: false, error: 'Forbidden - not your video' }, 403);
			}
			// Refused as too long: the refusal stands (a re-upload flag would reopen it uncounted)
			if (isTooLongRefused(video)) return apiError(c, 413, 'upload_too_large', { error: 'This video is longer than this account may upload', problem: 'video_too_long' });
			const result = await flagNeedsReupload(c.env as never, videoId, { reason, source: 'client', ownerId: video.userId ?? userId });
			if (result === 'closed') {
				return isTooLongRefused(await readVideo(c.env.videos, videoId))
					? apiError(c, 413, 'upload_too_large', { error: 'This video is longer than this account may upload', problem: 'video_too_long' })
					: apiError(c, 409, 'import_reupload');
			}
			if (result === 'missing') return c.json({ success: false, error: 'Video not found' }, 404);
			if (result === 'forbidden') return c.json({ success: false, error: 'Forbidden - not your video' }, 403);
			if (result === 'finished') return c.json({ success: false, error: 'The upload already finished' }, 409);
			return c.json({ success: true, result: { videoId, status: result } });
		} catch (error) {
			rethrowBusy(error);
			logger.error('[UploadFailed] Could not flag the upload', { videoId, error: error instanceof Error ? error.message : String(error) });
			c.header('Retry-After', '5');
			return c.json({ success: false, error: 'Could not record the failure, retry' }, 503);
		}
	}
}
