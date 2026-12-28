import { can, channelRoleOf, isShort } from "@al-ummah/shared-types";
import { Num, Str } from "../../lib/chanfana-params";
import { publicVideoFields, uploaderProcessingIssue } from '../../lib/transformations';
import { isVideoPubliclyVisible } from "../../lib/visibility";
import { string, z } from "zod";
import { Video as BusinessVideo, Channel as BusinessChannel, PaginationResponse, ResponseError } from "../../lib/types";
import { VideoView } from "../../lib/model/view";
import R2Repository, { rethrowBusy } from "../../lib/r2Repo";
import { logger } from '../../lib/logger';
import { OptionalAuthRoute, AppContext } from "../../base";
import { waitUntilOf } from "../../lib/search/ownership";
import { channelVideosFromIndex, isIndexCursor } from "../../lib/search/channelVideoIndex";
import { scanFill } from "../../lib/listFill";
import { PUBLIC_DISLIKES_COUNT } from "../../lib/reactions";
import { channelNameFields } from '../../lib/channelName';
import { publicCommentsCount } from '../../lib/comments';
import { showsCredits } from '../../lib/credits';

export class ChannelVideosList extends OptionalAuthRoute {
	schema = {
		tags: ["Channels"],
		summary: "List Channel Videos",
		description: "🔓 **Authentication Optional**: Get all videos from a specific channel. Returns additional private videos for channel roles with permission to view them.",
		request: {
			params: z.object({
				id: Str({
					description: "Channel ID",
					example: "e6367c19-a759-423e-be12-b52b098bce38"
				}),
			}),
			query: z.object({
				limit: Num({
					description: "Limit the number of videos to return",
					default: 12,
				}),
				cursor: string().describe("The last cursor returned from the previous request for pagination").optional(),
				sort: z.enum(["latest", "popular", "oldest"]).optional().default("latest").describe("Sort order for videos"),
				collaborations: z.enum(["true", "false"]).optional().describe("false: only the channel's own, without the ones it is credited on"),
			}),
			headers: z.object({
				channelId: Str({ description: "User's selected channel ID" }).optional().nullable(),
			}),
		},
		responses: {
			"200": {
				description: "Returns a list of videos for the channel",
				content: {
					"application/json": {
						schema: PaginationResponse.extend({ data: z.array(VideoView) }),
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
			"404": {
				description: "Channel not found",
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
		const startTime = Date.now();

		// Get validated data
		const request = await this.getValidatedData<typeof this.schema>();
		const { id: channelId } = request.params;
		const { limit, cursor, sort } = request.query;
		const userId = this.getUserId(c);

		logger.debug('Fetching channel videos', {
			channelId,
			limit,
			cursor,
			sort,
			userId,
			authenticated: !!userId
		});

		try {
			// Verify channel exists
			const channelBucket = c.env.channels;
			type ChannelType = z.infer<typeof BusinessChannel>;
			const channelRepo = new R2Repository<ChannelType>(channelBucket);
			const channel = await channelRepo.getObject(channelId);

			if (!channel) {
				logger.debug('Channel not found', { channelId });
				return c.json({
					success: false,
					error: `Channel ${channelId} not found`
				}, 404);
			}

			// Check if channel is deleted (soft delete)
			if (channel.isDeleted) {
				logger.debug('Channel is deleted', { channelId });
				return c.json({
					success: false,
					error: 'Channel not found'
				}, 404);
			}

			// Check if channel is hidden (moderation) - blocks everyone including owner
			if (channel.isHidden) {
				logger.debug('Channel is hidden', { channelId });
				return c.json({
					success: false,
					error: 'Channel not found'
				}, 404);
			}

			const role = channelRoleOf(channel, userId);
			if (channel.isPrivate && !can(role, 'channel.view_private')) {
				logger.debug('Private channel access denied', { channelId, userId });
				return c.json({
					success: false,
					error: 'Channel not found'
				}, 404);
			}

			// Get videos from R2 bucket
			const bucket = c.env.videos;
			type VideoType = z.infer<typeof BusinessVideo>;
			const repository = new R2Repository<VideoType>(bucket);
			const canViewPrivate = can(role, 'video.view_private');

			const isListed = (video: VideoType | null): video is VideoType => {
				if (!video) return false;
				// Must belong to this channel
				if (video.channelId !== channelId) {
					return false;
				}

				// Filter out soft-deleted videos
				if (video.isDeleted) {
					return false;
				}

				// Filter out moderation-hidden videos
				if (video.isHidden) {
					return false;
				}

				// Exclude Shorts (shared rule: ≤ 3 min and vertical/square, or the uploader's choice). Live streams are records of their own (the Live tab)
				if (isShort(video)) {
					return false;
				}

				return canViewPrivate || isVideoPubliclyVisible(video);
			};

			let limitedVideos: VideoType[];
			let nextCursor: string;
			let source: "index" | "scan" = "scan";
			let totalFiltered: number | undefined;

			// Ownership index: filter, sort and page in D1, then load only this
			// page's objects (the filter is re-applied to the loaded objects).
			const withCredits = request.query.collaborations !== 'false' && (await showsCredits(c.env as never, channel));
			const page = await channelVideosFromIndex<VideoType>(c.env as never, {
				channelId,
				cursor,
				limit,
				query: {
					sort: (sort || "latest") as "latest" | "popular" | "oldest",
					privateFor: canViewPrivate,
					notShort: true,
				},
				load: id => repository.getObject(id),
				isListed,
				credits: withCredits ? { format: 'long', isListed: (video) => !isShort(video) && isVideoPubliclyVisible(video) } : null,
				waitUntil: waitUntilOf(c as never),
			});

			if (page) {
				source = "index";
				limitedVideos = page.videos;
				nextCursor = page.cursor;
			} else {
				// Without an index (a local run): a bounded bucket scan that fills the page (lib/listFill.ts, #694)
				const scan = await scanFill<VideoType>({
					bucket,
					cursor: isIndexCursor(cursor) ? null : cursor,
					limit,
					load: key => repository.getObject(key),
					isListed,
					label: 'ChannelVideosList',
				});
				const byDate = (a: VideoType, b: VideoType) => new Date(b.dateCreated || 0).getTime() - new Date(a.dateCreated || 0).getTime();
				limitedVideos = scan.items.sort((a, b) =>
					sort === "popular" ? (b.views || 0) - (a.views || 0) : sort === "oldest" ? -byDate(a, b) : byDate(a, b));
				totalFiltered = scan.scanned;
				nextCursor = scan.cursor;
			}

			// Transform business videos to view models
			const transformToView = (video: VideoType) => {
				// A video this channel is credited on keeps its own channel's name and picture (R11)
				const owner = page?.owners?.get(video.id);
				return {
					...publicVideoFields(video),
					...(owner ? {} : uploaderProcessingIssue(video, channel, userId)),
					...channelNameFields(owner ?? channel),
					channelAvatarUrl: (owner ?? channel).avatarUrl || undefined,
					likesCount: video.likes?.length || 0,
					dislikesCount: PUBLIC_DISLIKES_COUNT,
					isShort: isShort(video),
					commentsCount: publicCommentsCount(video.comments),
				};
			};

			const response: PaginationResponse<ReturnType<typeof transformToView>> = {
				cursor: nextCursor || "",
				limit,
				data: limitedVideos.map(transformToView),
			};

			const duration = Date.now() - startTime;
			logger.debug('Successfully fetched channel videos', {
				channelId,
				videosCount: limitedVideos.length,
				totalFiltered,
				hasMore: Boolean(nextCursor),
				source,
				duration
			});

			return response;
		} catch (error) {
			rethrowBusy(error);
			logger.error('Error fetching channel videos', {
				channelId,
				error: error instanceof Error ? error.message : 'Unknown error'
			});
			return c.json({
				success: false,
				error: "Failed to fetch channel videos"
			}, 500);
		}
	}
}