import { can } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { roleOnRecord } from "../../lib/channelAccess";
import { isStoppedUpload } from '../../lib/uploads/lifecycle';
import { endProgress } from '../../lib/uploads/progress';
import { OpenAPIRoute } from "chanfana";
import { Str } from "../../lib/chanfana-params";
import { AuthenticatedRoute, AppContext } from '../../base';
import { z } from "zod";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { patchVideo } from '../../lib/videoWrites';
import { BunnyStreamClient as stream } from "../../lib/bunny/stream";
import Queue, { MessageType } from "../../lib/queue";
import { logger } from '../../lib/logger';
import { startProcessingLoop } from '../../lib/processing/loop';
import { startBunnySend } from '../../lib/uploads/bunny-lost';
import { isSourceChanged, isTooLongRefused, isUploadClosed, waitsForBunny } from '../../lib/media/source-changed';

export class UploadCompleteEndpoint extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Complete Video Upload",
		description: "🔒 **Authentication Required**: Finalize video upload and update status to processing.",
		request: {
			headers: z.object({
          channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
        }),
        body: {
				content: {
					"application/json": {
						schema: z.object({
							videoId: Str({ description: "Video ID from initiate endpoint" }),
							fileSize: z.number().optional().describe("Uploaded file size in bytes"),
							duration: z.number().optional().describe("Video duration in seconds"),
						}),
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Upload completed successfully",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								videoId: z.string(),
								status: z.string(),
								message: z.string(),
							}),
						}),
					},
				},
			},
			"401": {
				description: "Unauthorized - authentication required",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"403": {
				description: "Forbidden - user doesn't own this video",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"404": {
				description: "Video not found",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"413": {
				description: "The video was refused as longer than this account's plan allows (code upload_too_large, problem video_too_long): upload a shorter version as a new video",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"500": {
				description: "Internal server error",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
		},
	};

	async handle(c: AppContext) {
		// Get auth context
		const userId = this.getUserId(c);


		let videoId: string | undefined;
		// Owner the caller was authorised against (a channel member completes an upload owned by the channel owner)
		let authorizedOwner: string | undefined;

		try {
			// Get validated data
			const request = await this.getValidatedData<typeof this.schema>();
			videoId = request.body.videoId;
			const { fileSize, duration } = request.body;

			// Get video from storage to verify ownership
			const bucket = c.env.videos;
			type VideoType = z.infer<typeof BusinessVideo>;
			const repository = new R2Repository<VideoType>(bucket);
			const video = await repository.getObject(videoId);

			if (!video || isStoppedUpload(video)) {
				return c.json({
					success: false,
					error: "Video not found",
				}, 404);
			}

			// Check ownership: the channel of now; one that cannot be read is asked again, never refused
			let mayUpload: boolean;
			try {
				mayUpload = can(await roleOnRecord(c.env as never, video, userId), 'video.upload');
			} catch (error) {
				logger.warn('[UploadComplete] Channel record unavailable', { videoId, error: error instanceof Error ? error.message : String(error) });
				return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5' });
			}
			if (!mayUpload) {
				return c.json({
					success: false,
					error: "Forbidden - you can only complete uploads for your own videos",
				}, 403);
			}
			authorizedOwner = video.userId;
			// Refused as longer than the plan allows (lib/uploads/too-long.ts): finishing it again never reopens it
			if (isTooLongRefused(video)) {
				return apiError(c, 413, 'upload_too_large', { error: 'This video is longer than this account may upload', problem: 'video_too_long' });
			}

			// Bunny lost this upload: the send of the whole file is queued first (lib/uploads/bunny-lost.ts)
			const wait = waitsForBunny(video);
			if (wait) {
				try {
					await startBunnySend(c.env as never, videoId, wait);
				} catch (error) {
					logger.warn('[UploadComplete] Could not queue the send; the client asks again', { videoId, error: error instanceof Error ? error.message : String(error) });
					return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5' });
				}
			}

			// Update video status to processing with a conditional write on the
			// fresh video (SCALABILITY-AUDIT AV-3). A video that processing already
			// marked ready keeps that status (it never goes back to processing).
			let refusedMeanwhile = false;
			const saved = await patchVideo(repository, videoId, (fresh) => {
				// Refused as too long between the read above and this write: left as it is, answered like the read
				refusedMeanwhile = isTooLongRefused(fresh);
				if (refusedMeanwhile) return false;
				return {
					// A re-upload reopens a video whose bytes were not the file; finishing the old one does not
					// (nor one refused as too long: lib/uploads/too-long.ts)
					...(fresh.uploadStatus === 'ready' || isUploadClosed(fresh as never) ? {} : { uploadStatus: 'processing' as const }),
					dateModified: new Date().toISOString(),
					...(fileSize && { fileSize }),
					...(duration && { duration }),
					// The proxy's durable session copy and the upload-side flags are
					// not needed once uploaded (lib/uploads/lifecycle.ts)
					tusUpload: undefined,
					uploadWatch: undefined,
					...(fresh.processingIssue?.kind === 'needs_reupload' && !isSourceChanged(fresh as never) ? { processingIssue: undefined } : {}),
				} as Partial<VideoType>;
			}, { ownerId: video.userId, gone: isStoppedUpload });
			if (saved.status === 'missing') {
				return c.json({ success: false, error: "Video not found" }, 404);
			}
			if (saved.status === 'forbidden') {
				return c.json({ success: false, error: "Forbidden - you can only complete uploads for your own videos" }, 403);
			}
			if (refusedMeanwhile) {
				return apiError(c, 413, 'upload_too_large', { error: 'This video is longer than this account may upload', problem: 'video_too_long' });
			}

			await endProgress(c.env, videoId);

			// Send analytics event for completed upload
			const queue = new Queue(c.env.queue);
			await queue.send(MessageType.VideoUploadCompleted, {
				videoId,
				userId,
				channelId: video.channelId,
				title: video.title,
				fileSize,
				duration,
				timestamp: new Date().toISOString(),
			});

			// Check Bunny until the encode finishes (lib/processing/loop.ts)
			await startProcessingLoop(c.env as never, videoId, { reason: 'upload-complete' }).catch((error) =>
				logger.error('[UploadComplete] Could not start the processing check loop', { videoId, error: error instanceof Error ? error.message : String(error) }),
			);

			return c.json({
				success: true,
				result: {
					videoId,
					status: 'processing',
					message: 'Upload completed successfully. Video is now being processed.',
				},
			});

		} catch (error) {
			rethrowBusy(error);
			logger.error("Upload complete error:", error);

			// Try to update video status to failed if we have the videoId
			if (videoId && authorizedOwner) {
				try {
					const bucket = c.env.videos;
					type VideoType = z.infer<typeof BusinessVideo>;
					const repository = new R2Repository<VideoType>(bucket);
					// Conditional write; a video already processed (ready) is left alone
					const failed = await patchVideo(repository, videoId, (fresh) => fresh.uploadStatus === 'ready' ? false : {
						uploadStatus: 'failed' as const,
						dateModified: new Date().toISOString(),
					}, { ownerId: authorizedOwner, gone: isStoppedUpload });

					if (failed.status === 'ok' && failed.changed) {
						// Send failure event
						const queue = new Queue(c.env.queue);
						await queue.send(MessageType.VideoUploadFailed, {
							videoId,
							userId,
							title: failed.video.title,
							error: error.message || 'Unknown error',
							timestamp: new Date().toISOString(),
						});
					}
				} catch (updateError) {
					logger.error("Failed to update video status:", updateError);
				}
			}

			return c.json({
				success: false,
				error: "Failed to complete upload"
			}, 500);
		}
	}
}
