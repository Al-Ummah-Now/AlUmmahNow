/**
 * Upload a custom thumbnail for a video (owner only).
 *
 * POST /api/videos/:id/thumbnail  (multipart/form-data, field "thumbnail")
 *
 * The image is stored in the same Bunny.net image storage zone used for
 * profile/channel avatars and covers, and the video's thumbnailUrl is updated.
 * It must have the video's shape (lib/thumbnail/shape.ts): the studio crops
 * to it first; anything else is refused with 422 `thumbnail_shape`.
 */

import { answerMayNameClear } from '../../middleware/blur-guard';
import { recordImageOwner } from '../../lib/csam/imageOwners';
import { canOnVideo } from "../../lib/channelAccess";
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { AuthenticatedRoute, AppContext } from '../../base';
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { patchVideo } from '../../lib/videoWrites';
import { storeCustomThumbnail, type StoredThumbnail } from "../../lib/thumbnail/store";
import { bunnyRef } from "../../lib/media/providers";
import { validateImageBuffer, detectMimeType } from "../../lib/thumbnail/validator";
import { checkThumbnailShape, imageSize, resolveVideoSize } from "../../lib/thumbnail/shape";
import { fetchBunnyVideo } from "../../lib/processing/loop";
import { thumbnailProcessor } from "../../lib/thumbnail/processor";
import { requireSecret, requireEnvVar } from "../../lib/env-helpers";
import { addAuthToSchema } from "../../lib/openapi-auth";
import Queue, { MessageType } from "../../lib/queue";
import { logger } from '../../lib/logger';


const EXTENSIONS: Record<string, string> = {
	'image/jpeg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
};

export class VideoThumbnailUpload extends AuthenticatedRoute {
	schema = addAuthToSchema({
		tags: ["Videos"],
		summary: "Upload a custom video thumbnail",
		description: "🔒 **Authentication Required**: Upload a JPEG/PNG/WebP image (max 2MB, min 320x180) as the video's thumbnail. Only the video owner can do this. Send multipart/form-data with the image in the `thumbnail` field.",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
			}),
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Thumbnail uploaded and set on the video",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								thumbnailUrl: z.string(),
								thumbnailSizes: z.record(z.string(), z.string()),
							}),
						}),
					},
				},
			},
			"400": { description: "Invalid image", content: { "application/json": { schema: ResponseError } } },
			"401": { description: "Unauthorized", content: { "application/json": { schema: ResponseError } } },
			"403": { description: "Not the video owner", content: { "application/json": { schema: ResponseError } } },
			"404": { description: "Video not found", content: { "application/json": { schema: ResponseError } } },
			"422": { description: "The image does not have the video's shape (code thumbnail_shape, with expected and actual sizes): crop it first", content: { "application/json": { schema: ResponseError } } },
			"500": { description: "Internal server error", content: { "application/json": { schema: ResponseError } } },
		},
	}, 'required');

	async handle(c: AppContext) {
		const userId = this.getUserId(c);
		const request = await this.getValidatedData<typeof this.schema>();
		const { id } = request.params;

		try {
			type VideoType = z.infer<typeof BusinessVideo>;
			const repository = new R2Repository<VideoType>(c.env.videos);
			const video = await repository.getObject(id);

			if (!video || video.isDeleted) {
				return c.json({ success: false, error: "Video not found" }, 404);
			}

			if (!(await canOnVideo(c.env as never, video, userId, 'video.edit'))) {
				return c.json({ success: false, error: "Forbidden - you can only update your own videos" }, 403);
			}

			// chanfana only parses JSON bodies, so read the multipart form here
			const form = await c.req.parseBody();
			const file = form["thumbnail"] ?? form["file"];
			if (!file || typeof file === 'string') {
				return c.json({ success: false, error: "No image uploaded (expected multipart field 'thumbnail')" }, 400);
			}

			const buffer = await file.arrayBuffer();
			const validation = await validateImageBuffer(buffer, file.name);
			if (!validation.valid) {
				return c.json({ success: false, error: validation.error || "Invalid image" }, 400);
			}

			// Never a thumbnail of another shape than the video's (cards would crop or letterbox it)
			// Bunny's copy (new videos: its own GUID) tells the size when the record does not; no copy, the record's size
			const bunnyId = bunnyRef(video as never);
			const videoSize = await resolveVideoSize(video, async () => (bunnyId ? fetchBunnyVideo(c.env as never, bunnyId, video as never) : null));
			const shape = checkThumbnailShape(imageSize(new Uint8Array(buffer)), videoSize);
			if (!shape.ok) {
				logger.info('[VideoThumbnailUpload] Refused: wrong shape', { videoId: id, expected: shape.expected, actual: shape.actual });
				return c.json({ success: false, code: shape.code, error: shape.error, expected: shape.expected, actual: shape.actual }, 422);
			}

			// Use the sniffed type (magic bytes), not the client-declared one
			const mimeType = detectMimeType(new Uint8Array(buffer)) || 'image/jpeg';
			const extension = EXTENSIONS[mimeType] || 'jpg';

			// Where the Delivery settings store custom thumbnails (lib/thumbnail/store.ts); a unique path per upload
			let stored: StoredThumbnail;
			try {
				stored = await storeCustomThumbnail(c.env as never, id, buffer, { type: mimeType, extension });
			} catch (error) {
				logger.error('[VideoThumbnailUpload] Thumbnail storage failed', { videoId: id, error: error instanceof Error ? error.message : String(error) });
				return c.json({ success: false, error: "Failed to store thumbnail" }, 500);
			}
			const { thumbnailUrl, thumbnailSizes } = stored;

			// Conditional write on the fresh video (SCALABILITY-AUDIT AV-3)
			const saved = await patchVideo(repository, id, (fresh) => {
				if (fresh.isDeleted) return false;
				// A new thumbnail ends any shape flag on the old one
				delete (fresh as { thumbnailCheck?: unknown }).thumbnailCheck;
				return { thumbnailUrl, thumbnailType: 'custom' as const, thumbnailSizes, dateModified: new Date().toISOString() };
			}, { ownerId: video.userId });
			if (saved.status === 'forbidden') {
				return c.json({ success: false, error: "Forbidden - you can only update your own videos" }, 403);
			}
			if (saved.status === 'missing' || !saved.changed) {
				return c.json({ success: false, error: "Video not found" }, 404);
			}

			await recordImageOwner(c.env, thumbnailUrl, {
				kind: 'video_thumbnail', ownerId: userId, mediaHost: c.env.MEDIA_PUBLIC_HOST,
			});

			const queue = new Queue(c.env.queue);
			await queue.send(MessageType.VideoEdit, {
				videoId: id,
				userId,
				channelId: video.channelId,
				timestamp: new Date().toISOString(),
				action: 'thumbnail_upload',
			});

			logger.debug('[VideoThumbnailUpload] Thumbnail updated', {
				videoId: id,
				userId,
				thumbnailUrl,
				warnings: validation.warnings,
			});

			// The picture just sent, and nothing else
			answerMayNameClear(c, { ownerId: userId });
			return c.json({
				success: true,
				result: { thumbnailUrl, thumbnailSizes },
			});
		} catch (error) {
			rethrowBusy(error);
			logger.error('[VideoThumbnailUpload] Failed', {
				videoId: id,
				userId,
				error: error instanceof Error ? error.message : String(error),
			});
			return c.json({ success: false, error: "Failed to upload thumbnail" }, 500);
		}
	}
}
