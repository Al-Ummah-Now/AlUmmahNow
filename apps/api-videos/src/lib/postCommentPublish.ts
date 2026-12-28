/**
 * What makes a comment on a community post public, in one place: when it is posted, or when the channel
 * approves one that waited (site-wide comment approval, lib/platform/limits.ts commentApprovalRequired).
 *
 * A comment that waited carries `waiting` until its first approval takes it off, inside the conditional write
 * of the approval, so of two approvals at once exactly one counts and announces it. A comment the channel held
 * later (or one held before) has no marker: approving it only puts it back in the count, as before.
 *
 * The post's count holds comments anyone can see. Public replies under a comment that still waits (the
 * channel answered it) are kept in its `waiting.replies` and join the count when it is approved.
 */
import { channelParams, type Channel, type PostComment } from '@al-ummah/shared-types';
import { addToCommentIndex, patchComment } from './community-comments';
import { bumpPostComments } from './community-posts';
import { logger } from './logger';
import Queue, { MessageType } from './queue';
import { inBackground, notifyUser, notifyUserInBackground, type WaitUntilContext } from './websocket-notify';

const topLevelKey = (postId: string, commentId: string) => `comments/${postId}/top-level/${commentId}.json`;

/** Adds `delta` public comments to the post's count, or to the waiting comment they are replies to. */
export async function countPostComments(bucket: R2Bucket, postKey: string, postId: string, parentId: string | null | undefined, delta: number): Promise<void> {
	if (delta === 0) return;
	if (parentId) {
		let waits = false;
		await patchComment<never>(bucket, topLevelKey(postId, parentId), (parent) => {
			waits = !!parent.waiting;
			if (parent.waiting) parent.waiting.replies = Math.max(0, parent.waiting.replies + delta);
			return waits;
		});
		if (waits) return;
	}
	await bumpPostComments(bucket, postKey, delta);
}

/** A reply became public: its thread shows it (SCALABILITY-AUDIT AV-11: on the fresh parent) and the count has it. */
export async function countPublishedReply(bucket: R2Bucket, postKey: string, postId: string, parentId: string): Promise<void> {
	let counted = false;
	const { data: parent } = await patchComment<never>(bucket, topLevelKey(postId, parentId), (fresh) => {
		counted = true;
		fresh.repliesCount = (fresh.repliesCount || 0) + 1;
		if (fresh.waiting) fresh.waiting.replies += 1;
		// Its thread was removed by the channel: the reply joins the count when the thread comes back
		else if (fresh.removedBy === 'channel') fresh.removedCount = (fresh.removedCount ?? 0) + 1;
		else counted = false;
		return true;
	});
	// The parent was deleted meanwhile: keep the thread listed (the delete took it out of the index as reply-less)
	if (parent?.deletedAt && !parent.waiting) await addToCommentIndex(bucket, `comments/${postId}/top-level/index.json`, postId, parentId, 'start');
	if (!counted) await bumpPostComments(bucket, postKey, 1);
}

/** Tells the author of the comment that was answered (kept in their notification center, once per reply). */
export function notifyReplied(c: WaitUntilContext, comment: PostComment, replyToUserId: string | undefined, actorChannel: Partial<Channel> | null): void {
	if (!comment.parentCommentId || !replyToUserId || replyToUserId === comment.userId) return;
	notifyUserInBackground(c, replyToUserId, {
		notificationType: 'comment',
		notificationKey: 'commentReply',
		// Posted as a channel: its name per language (actorName_ar…), so an Arabic reader sees the Arabic name (#1610)
		params: actorChannel?.name?.trim() ? channelParams('actorName', actorChannel as Channel) : { actorName: comment.userDisplayName || '' },
		actionUrl: `/post/${encodeURIComponent(comment.postId)}`,
		actorUserId: comment.userId,
		entityId: comment.id,
		dedupeKey: `reply:${comment.id}`,
	});
}

const DEDUPE = { postCommentHeld: 'post-comment-held', videoCommentHeld: 'video-comment-held', commentEditHeld: 'comment-edit-held' } as const;

/**
 * Tells the channel's owner that a comment (on a post, on a video), or a new text of a public one, waits for
 * approval; it opens Studio's Held tab. Once per comment; `round`: once per round of its edits (lib/commentEdits.ts firstWaitingEdit).
 */
export function notifyWaitingForApproval(c: WaitUntilContext, channelId: string, comment: { id: string; userId: string }, key: keyof typeof DEDUPE = 'postCommentHeld', round?: string, params?: Record<string, string>): void {
	inBackground(c, `waiting comment ${comment.id}`, async () => {
		const object = await (c.env as { channels?: R2Bucket }).channels?.get(channelId);
		const channel = object ? await object.json<Channel>() : null;
		if (!channel?.userId || channel.userId === comment.userId) return;
		await notifyUser(c.env, channel.userId, {
			notificationType: 'comment',
			notificationKey: key,
			params: params ?? channelParams('channel', channel),
			actionUrl: `/studio/${encodeURIComponent(channelId)}/comments?tab=held`,
			actorUserId: comment.userId,
			entityId: comment.id,
			dedupeKey: [DEDUPE[key], comment.id, round].filter(Boolean).join(':'),
		});
	});
}

export function sendPostCommentCreated(env: { queue?: unknown }, postChannelId: string, comment: PostComment, actorChannelId: string | undefined): Promise<unknown> {
	return new Queue(env.queue as never).send(MessageType.PostCommentCreated, {
		postId: comment.postId,
		commentId: comment.id,
		channelId: postChannelId,
		actor: { userId: comment.userId, channelId: actorChannelId },
		parentCommentId: comment.parentCommentId,
		timestamp: comment.createdAt,
	});
}

/**
 * The first approval of a comment that waited: counted and announced as if it had just been posted. `waited`
 * is the marker the approval took off. The approval stands whatever happens to the announcements.
 */
export async function publishWaitingComment(
	c: WaitUntilContext & { env: { community_posts: R2Bucket; channels?: unknown; queue?: unknown } },
	postKey: string,
	postChannelId: string,
	comment: PostComment,
	waited: NonNullable<PostComment['waiting']>,
	authorOf: (commentId: string) => Promise<PostComment | null>,
): Promise<void> {
	const bucket = c.env.community_posts;
	if (comment.parentCommentId) await countPublishedReply(bucket, postKey, comment.postId, comment.parentCommentId);
	else await bumpPostComments(bucket, postKey, 1 + waited.replies);
	try {
		const actorChannelId = comment.channelId && comment.channelId !== comment.userId ? comment.channelId : undefined;
		await sendPostCommentCreated(c.env, postChannelId, comment, actorChannelId);
		if (!waited.replyToId) return;
		const target = await authorOf(waited.replyToId);
		if (!target || target.deletedAt) return;
		const object = actorChannelId ? await (c.env.channels as R2Bucket | undefined)?.get(actorChannelId) : null;
		notifyReplied(c, comment, target.userId, object ? await object.json<Partial<Channel>>() : null);
	} catch (error) {
		logger.warn('[PostComments] An approved comment was not announced', { commentId: comment.id, error: error instanceof Error ? error.message : String(error) });
	}
}
