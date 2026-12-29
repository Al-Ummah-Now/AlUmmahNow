import { finishByOfOpened } from '../../lib/uploads/finish-by';
import { bunnyLibraryForVideo, type LibraryHints } from '../../lib/bunny/libraries';
import { can } from '@al-ummah/shared-types';
import { apiError } from '../../lib/api-error';
import { isSourceChanged, isTooLongRefused, isUploadClosed } from '../../lib/media/source-changed';
import { roleOnRecord } from "../../lib/channelAccess";
import { OpenAPIRoute } from "chanfana";
import { Str } from "../../lib/chanfana-params";
import { AuthenticatedRoute, AppContext } from '../../base';
import { z } from "zod";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import { addAuthToSchema } from "../../lib/openapi-auth";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { bunnyRef } from "../../lib/media/providers";
import { generateTUSConfig, createTusProxySession, deleteTusProxySession, TUS_PROXY_SESSION_TTL_SECONDS } from "../../lib/bunny/tus";
import { buildTusUploadId, type VideoTusUpload } from "./tus/tusProxy";
import { isStoppedUpload, reopenForReupload, type UploadVideo } from "../../lib/uploads/lifecycle";
import { earlierFile } from '../../lib/uploads/same-file';
import { logger } from '../../lib/logger';
import { uploadsToBunny } from '../../lib/media/ingest';
import { MIN_TUS_CHUNK_BYTES, R2_TUS_CHUNK_BYTES } from '../../lib/media/r2-tus';

/**
 * Upload Resume Endpoint
 *
 * Re-authorises an unfinished upload of the SAME Bunny video: a new TUS proxy
 * session (send as `tusSessionId` upload metadata) and, while Bunny still
 * holds the bytes, the proxy upload id to resume at Bunny's offset. The client
 * calls it when the proxy answers 404 (session or upload gone), after a page
 * reload or browser crash, or for a bulk-queue file whose session expired.
 * Bunny credentials never reach the client.
 */
export class UploadResumeEndpoint extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ["Videos"],
		summary: "Resume Video Upload",
		description: "Re-authorize an unfinished upload of the same video: returns a new TUS proxy session id and, when the earlier upload still exists at Bunny, its proxy upload id (resume at its offset). Any not-yet-finished upload of the caller can be resumed; a finished one answers 409 with completed: true.",
		request: {
			headers: z.object({
          channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
        }),
        params: z.object({
				videoId: Str({ description: "Video ID to resume upload for" }),
			}),
		},
		responses: {
			"200": {
				description: "Resume configuration generated successfully",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								videoId: z.string().describe("Video GUID for upload"),
								tusSessionId: z.string().describe("New TUS proxy session id (send as tusSessionId upload metadata)"),
								tusUploadId: z.string().optional().describe("Proxy upload id of the earlier upload, when Bunny may still hold its bytes: resume at /api/videos/tus/<tusUploadId>"),
								tusUploadFileSize: z.number().optional().describe("Size in bytes of the earlier upload (tusUploadId); a different file must start a new upload instead of resuming it"),
								tusUploadFileName: z.string().optional().describe("The file name that earlier upload (tusUploadId) was created with, when known. Without a hash to compare, resume it only with a file of this name and the same size"),
								tusUploadFileHash: z.string().optional().describe("SHA-256 (hex) of the first and last MiB of the earlier upload's file, when its client sent it (filehash upload metadata). Resume it only with a file of the same hash; the name may have changed"),
								expiresAt: z.string().describe("ISO 8601 datetime when the session expires"),
								finishBy: z.string().optional().describe("The last day to finish this upload (a date, YYYY-MM-DD); after it the upload is removed. Every byte moves it to 14 days later. Absent when nothing is removed: then name no day"),
								chunkSize: z.number().describe("Recommended chunk size in bytes"),
								minChunkSize: z.number().describe("Smallest chunk worth sending on a slow or broken line, in bytes: a chunk that breaks is lost whole, so size it by the measured speed"),
								resumable: z.boolean().describe("Whether upload supports resume"),
								videoMetadata: z.object({
									title: z.string().describe("Video title"),
									uploadStatus: z.string().describe("Current upload status"),
									fileSize: z.number().optional().describe("Expected file size in bytes"),
									mimeType: z.string().optional().describe("MIME type of the video"),
								}).describe("Video metadata"),
							}),
						}),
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
			"409": {
				description: "Conflict - video upload already completed",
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
	}, 'required');

	async handle(c: AppContext) {
		// Get auth context
		const userId = this.getUserId(c);


		try {
			// Get validated data
			const request = await this.getValidatedData<typeof this.schema>();
			const videoId = request.params.videoId;

			// Get video from storage
			const bucket = c.env.videos;
			type VideoType = z.infer<typeof BusinessVideo>;
			const repository = new R2Repository<VideoType>(bucket);
			const video = await repository.getObject(videoId);

			// An abandoned placeholder (the upload reaper deleted it at Bunny) is gone too
			if (!video || isStoppedUpload(video)) {
				return c.json({
					success: false,
					error: "Video not found. Please initiate a new upload.",
				}, 404);
			}

			// Check ownership: the channel of now; one that cannot be read is asked again, never refused
			let mayUpload: boolean;
			try {
				mayUpload = can(await roleOnRecord(c.env as never, video, userId), 'video.upload');
			} catch (error) {
				logger.warn('[UploadResume] Channel record unavailable', { videoId, error: error instanceof Error ? error.message : String(error) });
				return apiError(c, 503, 'service_unavailable', undefined, { 'Retry-After': '5' });
			}
			if (!mayUpload) {
				return c.json({
					success: false,
					error: "Forbidden - you can only resume uploads for your own videos",
				}, 403);
			}

			// Its bytes were not the file: only the import sends it again
			if (isSourceChanged(video)) return apiError(c, 409, 'import_reupload');
			// Refused as longer than the plan allows (lib/uploads/too-long.ts): its session was given back, so the same
			// video never takes another file; a shorter version is a new upload, counted like any other
			if (isTooLongRefused(video)) return apiError(c, 413, 'upload_too_large', { error: 'This video is longer than this account may upload', problem: 'video_too_long' });

			// Any upload that has not finished can be resumed; a finished one
			// tells the client so (it treats the file as uploaded).
			const uploadStatus = video.uploadStatus || 'initiated';
			if (uploadStatus === 'ready' || uploadStatus === 'processing') {
				return c.json({
					success: false,
					completed: true,
					error: `Cannot resume upload - video status is '${uploadStatus}'. Upload has already been completed.`,
				}, 409);
			}

			// Get Bunny.net configuration
			// The library the video was created in (lib/bunny/libraries.ts)
			const library = await bunnyLibraryForVideo(c.env as never, video as LibraryHints);
			const bunnyKey = library.apiKey;
			const libraryId = library.libraryId;

			if (isNaN(libraryId)) {
				return c.json({
					success: false,
					error: "Bunny Stream library ID is invalid"
				}, 500);
			}

			// New proxy session for the same video (the proxy signs every Bunny
			// request itself; this signature only fills the stored session).
			const tusConfig = await generateTUSConfig(libraryId, bunnyKey, bunnyRef(video as never) ?? videoId, 1);
			let tusSessionId: string;
			try {
				tusSessionId = await createTusProxySession(c.env.TUS_SESSIONS, {
					videoId,
					userId,
					channelId: video.channelId,
					tusConfig,
					uploadRound: (video as { uploadRound?: number }).uploadRound,
				});
			} catch (error) {
				logger.warn('[UploadResume] Session store unavailable', { videoId, error: error instanceof Error ? error.message : String(error) });
				c.header('Retry-After', '5');
				return c.json({ success: false, error: 'Session store unavailable, retry' }, 503);
			}

			// The earlier upload, while Bunny (or our own target, lib/media/r2-tus.ts) may still hold its bytes
			const durable = (video as VideoType & { tusUpload?: VideoTusUpload }).tusUpload;
			const tusUploadId = durable?.sessionId && (durable.bunnyUploadUrl || durable.target === 'r2') ? buildTusUploadId(durable.sessionId, videoId) : undefined;

			// Record the resume attempt; best effort, never blocks the upload
			// (conditional write on the fresh video, SCALABILITY-AUDIT AV-3)
			const resumedAt = new Date().toISOString();
			let stopped = false;
			try {
				// A re-upload of a flagged video reopens it (back to uploading,
				// needs_reupload cleared); it is flagged again if this attempt fails.
				const saved = await repository.updateObject(videoId, (fresh) => {
					stopped = isStoppedUpload(fresh) || isUploadClosed(fresh);
					if (stopped || fresh.userId !== video.userId || fresh.uploadStatus === 'ready' || fresh.uploadStatus === 'processing') return false;
					reopenForReupload(fresh as UploadVideo);
					Object.assign(fresh, { dateModified: resumedAt, lastResumeAt: resumedAt });
					return true;
				});
				if (!saved) stopped = true;
			} catch (error) {
				logger.warn('[UploadResume] Could not record the resume attempt', { videoId, error: error instanceof Error ? error.message : String(error) });
			}

			// Stopped or deleted meanwhile: the session goes with it
			if (stopped) {
				await deleteTusProxySession(c.env.TUS_SESSIONS, userId, tusSessionId).catch(() => undefined);
				return apiError(c, 404, 'video_not_found', { error: 'Video not found. Please initiate a new upload.' });
			}

			return c.json({
				success: true,
				result: {
					videoId,
					tusSessionId,
					...(tusUploadId ? { tusUploadId, tusUploadFileSize: durable?.fileSize, ...earlierFile(durable) } : {}),
					expiresAt: new Date(Date.now() + TUS_PROXY_SESSION_TTL_SECONDS * 1000).toISOString(),
					...(await finishByOfOpened(c.env as never)),
					// Our own target takes bigger chunks (lib/media/r2-tus.ts); a resumed upload's earlier parts may be smaller
					chunkSize: uploadsToBunny(video as never) ? tusConfig.chunkSize : R2_TUS_CHUNK_BYTES,
					minChunkSize: MIN_TUS_CHUNK_BYTES,
					resumable: true,
					videoMetadata: {
						title: video.title,
						uploadStatus: uploadStatus === 'failed' ? 'uploading' : uploadStatus,
						fileSize: video.fileSize,
						mimeType: video.originalFormat,
					},
				},
			});

		} catch (error) {
			rethrowBusy(error);
			logger.error("Upload resume error:", error);
			return c.json({
				success: false,
				error: "Failed to generate resume configuration"
			}, 500);
		}
	}
}
