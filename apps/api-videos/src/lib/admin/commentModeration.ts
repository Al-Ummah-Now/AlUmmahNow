/**
 * A platform moderator's decision to hide a comment, or to show it again (admin-api POST /internal/admin/comment-moderation).
 * The same hold AI review's Hide puts on a comment (`heldBy: 'moderation'`): only its author and the channel still
 * see it, and the channel cannot release it. Written through the comment moderation library, so the comment
 * indexes, the public count and open pages follow.
 */
import { moderatePostComment, moderateVideoComment, type ModerationContext, type ModerationOutcome } from '../channelComments/moderation';
import { postChannelId } from '../community-posts';

export interface CommentHold {
	on: 'video' | 'post';
	parentId: string;
	commentId: string;
	actorId: string;
}

/** Runs a platform decision on the comment where it is stored. */
async function platformDecision(env: ModerationContext['env'], input: CommentHold, action: 'hold' | 'restore', executionCtx?: ModerationContext['executionCtx']): Promise<ModerationOutcome> {
	const c: ModerationContext = { env, executionCtx, platform: true };
	if (input.on === 'video') return moderateVideoComment(c, input.parentId, input.commentId, action, input.actorId);
	const channelId = await postChannelId({ community_posts: env.community_posts, SEARCH_DB: env.SEARCH_DB as D1Database | undefined }, input.parentId);
	return channelId ? moderatePostComment(c, channelId, input.parentId, input.commentId, action, input.actorId) : { ok: false, error: 'not_found' };
}

/** What was done; `changed: false` when it was already hidden. */
export async function holdComment(env: ModerationContext['env'], input: CommentHold, executionCtx?: ModerationContext['executionCtx']): Promise<{ found: boolean; changed: boolean }> {
	const outcome = await platformDecision(env, input, 'hold', executionCtx);
	if (outcome.ok === true) return { found: true, changed: outcome.changed };
	const { error } = outcome as Extract<ModerationOutcome, { ok: false }>;
	// Held by moderation or removed by its channel: nobody sees it already
	if (error === 'held_by_moderation' || error === 'removed') return { found: true, changed: false };
	if (error === 'not_found') return { found: false, changed: false };
	throw new Error(`The comment could not be held: ${error}`);
}

/**
 * Lifts that hold. `changed: false` when moderation does not hold the comment; `waiting` when it still is not
 * public, because its channel has to approve it. A deleted comment is not found.
 */
export async function releaseComment(env: ModerationContext['env'], input: CommentHold, executionCtx?: ModerationContext['executionCtx']): Promise<{ found: boolean; changed: boolean; waiting?: boolean }> {
	const outcome = await platformDecision(env, input, 'restore', executionCtx);
	if (outcome.ok === true) return { found: true, changed: outcome.changed, waiting: outcome.held === true };
	const { error } = outcome as Extract<ModerationOutcome, { ok: false }>;
	if (error === 'not_found') return { found: false, changed: false };
	throw new Error(`The comment could not be shown again: ${error}`);
}
