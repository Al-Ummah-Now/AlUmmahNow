import { Str } from "../../lib/chanfana-params";
import { z } from "zod";
import { Video, ResponseError } from "../../lib/types";
import R2Repository from "../../lib/r2Repo";
import { maySpeakAs, ownsRecord } from "../../lib/channelAccess";
import { AuthenticatedRoute, AppContext } from '../../base';
import { MAX_COMMENT_LENGTH, StoredComment, findStoredComment, getCommentSettings, normalizeCommentText, publicComment } from "../../lib/comments";
import { announceVideoCommentEdit, editComment, firstWaitingEdit, type EditOutcome } from "../../lib/commentEdits";
import { blockedChannelsOf } from "../../lib/channelComments/blocks";
import { notifyWaitingForApproval } from "../../lib/postCommentPublish";
import { commentApprovalRequired } from "../../lib/platform/limits";
import { isClosedTo } from '../../lib/videoReadAccess';


export class CommentUpdate extends AuthenticatedRoute {
	schema = {
		tags: ["Comments"],
		summary: "Update a comment for a video",
		description: "Only its author may. Where comments wait for approval (the video holds them, or the site has every comment wait), a new text for a public comment waits too: the answer has it with `isEditHeld: true`, and everyone else sees the earlier text until the channel approves it.",
		request: {
			params: z.object({
				id: Str({ description: "Video id" }),
				cid: Str({ description: "Comment id" }),
			}),
			headers: z.object({
				// A missing header reaches the schema as null (#1139): no channel means as yourself
				channelId: Str({ description: "The caller's active channel; optional (only the comment's author may edit it)" }).optional().nullable(),
			}),
			body: {
				content: {
					"application/json": {
						// Accepts `text` (preferred) or `content` (shared-types CommentUpdateRequest)
						schema: z.object({
							text: z.string().optional(),
							content: z.string().optional(),
						}),
					},
				},
			},
		},
		responses: {
			"200": {
				description: "Returns the updated comment",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							result: z.object({
								comment: z.object({
									id: z.string(),
									text: z.string(),
									videoId: z.string(),
									isEditHeld: z.boolean().optional().describe("`text` waits for the channel's approval; others see the earlier text"),
								}),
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
		const request = await this.getValidatedData<typeof this.schema>();

		const { id, cid } = request.params;
		const userId = this.getUserId(c);

		// Get the video and find the comment
		const bucket = c.env.videos;
		type VideoType = z.infer<typeof Video>;
		const repository = new R2Repository<VideoType>(bucket);
		const video = await repository.getObject(id);

		if (!video) {
			return c.json({
				success: false,
				error: "Video not found",
			}, 404);
		}

		// Check privacy permissions
		if (await isClosedTo(c.env, video, userId)) {
			return c.json({
				success: false,
				error: "Video not found", // Don't reveal that private video exists
			}, 404);
		}

		// Top-level comment or reply
		const found = findStoredComment(video.comments as unknown as StoredComment[], cid);
		if (!found || found.comment.isDeleted) {
			return c.json({
				success: false,
				error: "Comment not found",
			}, 404);
		}

		// Only the comment author may edit it, while they may still speak as the channel it shows
		if (found.comment.userId !== userId || !(await maySpeakAs(c.env as never, found.comment.channelId, userId))) {
			return c.json({
				success: false,
				error: "Forbidden",
			}, 403);
		}

		const text = normalizeCommentText(request.body);
		if (!text) {
			return c.json({ success: false, error: "Comment text is required" }, 400);
		}
		if (text.length > MAX_COMMENT_LENGTH) {
			return c.json({ success: false, error: `Comment text must be at most ${MAX_COMMENT_LENGTH} characters` }, 400);
		}

		// The owner's own comments never wait, as when they are posted
		const approvalRequired = await commentApprovalRequired(c.env);
		const exempt = await ownsRecord(c.env as never, video, userId);
		const blockedBy = exempt ? new Set<string>() : await blockedChannelsOf(c.env.SEARCH_DB as never, userId);
		let tell = false;

		// Conditional write (SCALABILITY-AUDIT AV-2): the edit is applied to the
		// fresh video, so concurrent comments, likes or edits are not overwritten.
		let updatedComment = found.comment;
		let outcome = 'unchanged' as EditOutcome;
		const { data: saved, rejected } = await repository.updateObjectOrReject<{ status: 403 | 404; error: string }>(id, (fresh) => {
			const target = findStoredComment(fresh.comments as unknown as StoredComment[], cid);
			if (!target || target.comment.isDeleted) return { reject: { status: 404, error: "Comment not found" } };
			if (target.comment.userId !== userId) return { reject: { status: 403, error: "Forbidden" } };
			updatedComment = target.comment;
			const at = new Date().toISOString();
			outcome = editComment(target.comment, 'text', text, !exempt && (approvalRequired || getCommentSettings(fresh) === 'held'), at);
			if (outcome === 'published') target.comment.dateModified = at;
			tell = outcome === 'waiting' && !blockedBy.has(fresh.channelId ?? '') && firstWaitingEdit(target.comment);
			return outcome !== 'unchanged';
		});
		if (!saved) {
			return c.json({ success: false, error: "Video not found" }, 404);
		}
		if (rejected) {
			return c.json({ success: false, error: rejected.error }, rejected.status);
		}

		// A text that waits is announced when the channel approves it
		if (outcome === 'published') await announceVideoCommentEdit(c, id, found.parent?.id ?? null, updatedComment);
		if (tell && saved.channelId) notifyWaitingForApproval(c, saved.channelId, updatedComment, 'commentEditHeld', updatedComment.pendingEdit?.at);

		return {
			success: true,
			// As its author sees it: no dislikes (2026-11-12), no moderation notes, their new text while it waits
			result: {
				comment: {
					...publicComment(updatedComment),
					...(updatedComment.pendingEdit ? { text: updatedComment.pendingEdit.text, isEditHeld: true } : {}),
				},
			},
		};
	}
}
