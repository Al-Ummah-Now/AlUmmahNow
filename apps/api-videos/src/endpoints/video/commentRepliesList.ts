import { commentSettingsOf } from "../../lib/contentFlags";
import { canOnVideo } from "../../lib/channelAccess";
import { Num, Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { OptionalAuthRoute, AppContext } from '../../base';
import { logger } from "../../lib/logger";
import { isVideoRemoved, isRestrictedVideo } from "../../lib/visibility";
import {
	CommentViewer,
	DEFAULT_COMMENT_PAGE_SIZE,
	MAX_COMMENT_PAGE_SIZE,
	isCommentVisible,
	paginateReplies,
	StoredComment,
} from "../../lib/comments";
import { toCommentListItems, withAuthorRoles } from "../../lib/commentAuthors";
import { reactorId } from "../../lib/reactions";
import { CommentListItemSchema } from "./commentList";
import { isClosedTo } from '../../lib/videoReadAccess';

/**
 * GET /api/videos/:id/comments/:cid/replies
 *
 * Replies are one level deep (stored in the top-level comment's `replies`)
 * and listed oldest first so a thread reads as a conversation.
 */
export class CommentRepliesList extends OptionalAuthRoute {
	schema = {
		tags: ["Comments"],
		summary: "List replies to a video comment",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
				cid: Str({ description: "Top-level comment id" }),
			}),
			query: z.object({
				limit: Num({ description: `Page size (max ${MAX_COMMENT_PAGE_SIZE})`, default: DEFAULT_COMMENT_PAGE_SIZE }).optional(),
				cursor: Str({ description: "Cursor returned by the previous page", required: false }),
			}),
		},
		responses: {
			"200": {
				description: "A page of replies (oldest first)",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								replies: z.array(CommentListItemSchema),
								nextCursor: z.string().nullable(),
								total: z.number(),
							}),
						}),
					},
				},
			},
			"404": {
				description: "Video or comment not found",
				content: { "application/json": { schema: ResponseError } },
			},
		},
	};

	async handle(c: AppContext) {
		const request = await this.getValidatedData<typeof this.schema>();
		const { id, cid } = request.params;
		const { limit, cursor } = request.query;
		const userId = this.getUserId(c);
		// The viewer's current identity: the channel, or the member themselves without one
		const viewerChannelId = userId ? reactorId(c.req.header('channelId'), userId) : undefined;

		type VideoType = z.infer<typeof Video>;
		const video = await new R2Repository<VideoType>(c.env.videos).getObject(id);
		if (!video || isVideoRemoved(video) || (await isClosedTo(c.env, video, userId))) {
			return c.json({ success: false, error: "Object not found" }, 404);
		}

		// Held comments show to the video's owner and to channel admins and moderators
		const viewer: CommentViewer = { userId, isVideoOwner: await canOnVideo(c.env as never, video, userId, 'comment.moderate') };
		const parent = ((video.comments || []) as unknown as StoredComment[]).find((cm) => cm.id === cid);
		if ((await commentSettingsOf(c.env, video)) === 'off' || !parent || !isCommentVisible(parent, viewer)) {
			return c.json({ success: false, error: "Object not found" }, 404);
		}

		const page = paginateReplies<StoredComment>(parent, limit, cursor, viewer);
		const replies = await withAuthorRoles(c.env, { id, channelId: video.channelId }, await toCommentListItems(c.env, page.items, viewerChannelId, viewer, { videoId: id, commentId: cid }));

		logger.debug('[CommentRepliesList] Listed replies', { videoId: id, commentId: cid, count: replies.length, total: page.total });

		return {
			success: true,
			result: { replies, nextCursor: page.nextCursor, total: page.total },
		};
	}
}
