import { uploadCollection } from "../../lib/channelCollection";
import { uploadIdentity } from "../../lib/channelAccess";
import { Bool, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video as BusinessVideo, ResponseError } from "../../lib/types";
import { VideoInput } from "../../lib/model/input";
import { VideoView } from "../../lib/model/view";
import { transformVideoToView } from "../../lib/transformations";
import R2Repository from "../../lib/r2Repo";
import { BunnyStreamClient as stream } from "../../lib/bunny/stream";
import Queue, { MessageType } from "../../lib/queue";
import { requireSecret } from "../../lib/env-helpers";
import { logger } from '../../lib/logger';
import { AuthenticatedRoute, AppContext } from '../../base';
import { planIngest } from "../../lib/media/ingest";
import { markUploadCreated } from "../../lib/uploads/reaper";
import { scanInBackground, videoScanAbout, videoScanText } from '../../lib/moderation-scan';

export class VideoCreate extends AuthenticatedRoute {
	schema = {
		tags: ["Videos"],
		summary: "Create a new Video",
		description: "🔒 **Authentication Required**: This endpoint requires a valid JWT token in the Authorization header (Bearer <token>).",
		request: {
			headers: z.object({
				channelId: Str({ description: "Channel ID" }).optional().nullable(),
			}),
			body: {
				content: {
					"application/json": {
						schema: VideoInput,
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Returns the created video",
				content: {
					"application/json": {
						schema: z.object({
							success: Bool(),
							result: z.object({
								video: VideoView,
							}),
						}),
					},
				},
			},
			"400": {
				description: "Bad request - invalid input data",
				content: {
					"application/json": {
						schema: ResponseError,
					},
				},
			},
			"401": {
				description: "Unauthorized - missing or invalid authentication token",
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
		// Get validated data
		const request = await this.getValidatedData<typeof this.schema>();

		const { channelId } = request.headers;
		const { format, ...inputVideo } = request.body;

		// Get authenticated user ID
		const effectiveUserId = this.getUserId(c);

		// A channel member's video belongs to the channel's owner (lib/channelAccess.ts)
		const { ownerId, uploadedBy } = uploadIdentity(c, effectiveUserId);

		// Our own id; Bunny gets a video (its GUID kept as the ref) only when the Delivery settings
		// send uploads there (lib/media/ingest.ts)
		const key = await requireSecret(c.env["bunny-stream-key"], 'bunny-stream-key');
		const libraryId = parseInt(await requireSecret(c.env.bunny_stream_library_id, 'bunny_stream_library_id'), 10);
		const bunnyStream = new stream(key).forEnv(c.env);
		const plan = await planIngest(c.env as never, channelId, async () => {
			// The channel's (or, for a user-level video, the owner's) Bunny collection
			// (lib/channelCollection.ts). The channel id itself is not a collection id.
			const collectionId = await uploadCollection(c.env, bunnyStream, libraryId, channelId, ownerId);
			const bunnyVideo = await bunnyStream.createVideo(libraryId, {
				title: inputVideo.title,
				...(collectionId ? { collectionId } : {}),
			});
			// Ours: the reaper may remove it if its record never lands (lib/uploads/reaper.ts)
			await markUploadCreated(c.env.global_settings, bunnyVideo.guid, { userId: effectiveUserId, channelId });
			return { guid: bunnyVideo.guid, libraryId };
		});

		// Create the business video object
		const video = {
			...inputVideo,
			id: plan.videoId,
			media: plan.media,
			...(plan.bunny ? { bunnyLibraryId: plan.bunny.libraryId } : {}),
			userId: ownerId,
			...(uploadedBy ? { uploadedBy } : {}),
			channelId,
			dateCreated: new Date().toISOString(),
			dateModified: new Date().toISOString(),
			views: 0,
			availableResolutions: inputVideo.availableResolutions || [],
			comments: [],
			likes: [],
			dislikes: [],
			isPublic: inputVideo.isPublic ?? true,
			isLive: inputVideo.isLive ?? false,
			// Ensure localized fields are stored
			titleLocalized: inputVideo.titleLocalized,
			descriptionLocalized: inputVideo.descriptionLocalized,
			// Upload as Short / as video; 'auto' (or absent) leaves it to detection
			...(format === 'short' || format === 'video' ? { format } : {}),
		};

		// Save the video to the repository
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof BusinessVideo>;
		const repository = new R2Repository<VideoType>(bucket);
		await repository.putObject(video.id, video as VideoType);

		// Send queue message for video creation
		const queue = new Queue(c.env.queue);
		await queue.send(MessageType.VideoCreate, {
			videoId: video.id,
			userId: effectiveUserId,
			channelId: channelId,
			timestamp: new Date().toISOString(),
		});

		scanInBackground(c, { surface: 'video_metadata', event: 'create', subjectId: video.id, authorId: effectiveUserId, channelId, text: videoScanText(video), about: videoScanAbout(video) });

		// Transform to view model for response
		const videoView = transformVideoToView(video as VideoType);

		// Return the created video
		return {
			success: true,
			result: { video: videoView },
		};
	}
}
