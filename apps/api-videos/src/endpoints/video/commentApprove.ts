import { canOnVideo } from "../../lib/channelAccess";
import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { TextChangedResponse, TextVersion } from "../../lib/channelComments/textVersion";
import { AuthenticatedRoute, AppContext } from '../../base';
import { logger } from "../../lib/logger";
import { isVideoRemoved } from "../../lib/visibility";
import { moderateVideoComment, moderationStatus, refusalBody } from "../../lib/channelComments/moderation";

/**
 * POST /api/videos/:id/comments/:cid/approve
 *
 * Publishes a comment that was held for review, or the new text its writer gave
 * a public one (lib/channelComments/moderation.ts). Only the channel's comment
 * moderators may. Viewers with the page open get it at once.
 */
export class CommentApprove extends AuthenticatedRoute {
	schema = {
		tags: ["Comments"],
		summary: "Approve a held comment (video owner only)",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
				cid: Str({ description: "Comment or reply id" }),
			}),
			query: z.object({ textVersion: TextVersion }),
		},
		responses: {
			"200": { description: "Comment published", content: { "application/json": { schema: z.object({ success: z.boolean() }) } } },
			"403": { description: "Not the video owner", content: { "application/json": { schema: ResponseError } } },
			"404": { description: "Video or comment not found", content: { "application/json": { schema: ResponseError } } },
			"409": TextChangedResponse,
		},
	};

	async handle(c: AppContext) {
		const request = await this.getValidatedData<typeof this.schema>();
		const { id, cid } = request.params;
		const userId = this.getUserId(c);

		type VideoType = z.infer<typeof Video>;
		const repository = new R2Repository<VideoType>(c.env.videos);
		const video = await repository.getObject(id);
		if (!video || isVideoRemoved(video)) {
			return c.json({ success: false, error: "Object not found" }, 404);
		}
		// The video's owner, or a channel admin or moderator (comment.moderate)
		if (!(await canOnVideo(c.env as never, video, userId, 'comment.moderate'))) {
			return c.json({ success: false, error: "Forbidden" }, 403);
		}

		const outcome = await moderateVideoComment(c as never, id, cid, 'approve', userId, undefined, request.query?.textVersion);
		if (outcome.ok === false) {
			// One the channel removed is not there to approve: Studio restores it
			if (outcome.error === 'not_found' || outcome.error === 'removed') return c.json({ success: false, error: "Comment not found" }, 404);
			return c.json({ success: false, ...refusalBody(outcome) }, moderationStatus(outcome.error));
		}

		logger.debug('[CommentApprove] Comment approved', { videoId: id, commentId: cid });
		return { success: true };
	}
}
