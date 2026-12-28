/**
 * Editing a comment where comments wait for approval (the site-wide switch, or a video that holds its comments).
 *
 * The approved text stays public and the new one is stored beside it (`pendingEdit`) until the channel approves
 * it, so a thread, its likes and its replies never leave the page over a corrected word. A comment that is not
 * public yet has nothing to keep: its text is replaced, and the whole comment waits as before.
 */
import type { PendingCommentEdit, PostComment } from '@al-ummah/shared-types';
import type { StoredComment } from './comments';
import { logger } from './logger';
import { scanInBackground } from './moderation-scan';
import Queue, { MessageType } from './queue';
import { broadcastInBackground, type WaitUntilContext } from './websocket-notify';

interface EditableComment {
	status?: string;
	heldBy?: string;
	heldFrom?: string;
	/** A post comment that was never public (shared-types PostComment.waiting) */
	waiting?: unknown;
	isEdited?: boolean;
	pendingEdit?: PendingCommentEdit;
}

/** `published`: the stored text changed. `waiting`: the new text waits. `withdrawn`: back to the approved text. */
export type EditOutcome = 'unchanged' | 'published' | 'waiting' | 'withdrawn';

/** Held as a whole, whatever becomes of a platform hold on it: approving it shows its text. */
function waitsWhole(comment: EditableComment): boolean {
	return comment.status === 'held' && (comment.heldBy !== 'moderation' || !!comment.heldFrom || !!comment.waiting);
}

/** Writes an author's edit to the stored comment. `field` holds its text; `needsApproval`: approval applies to this author here. */
export function editComment<K extends string>(comment: EditableComment & Partial<Record<K, unknown>>, field: K, text: string, needsApproval: boolean, at: string): EditOutcome {
	const stored = comment as EditableComment & Record<string, unknown>;
	if (stored[field] === text) {
		if (!comment.pendingEdit) return 'unchanged';
		delete comment.pendingEdit;
		return 'withdrawn';
	}
	if (needsApproval && !waitsWhole(comment)) {
		if (comment.pendingEdit?.text === text) return 'unchanged';
		comment.pendingEdit = { text, at };
		return 'waiting';
	}
	stored[field] = text;
	comment.isEdited = true;
	delete comment.pendingEdit;
	return 'published';
}

/** Makes the waiting text the comment's own (the channel approved it, or holds the whole comment). False when none waits. */
export function applyPendingEdit<K extends string>(comment: EditableComment & Partial<Record<K, unknown>>, field: K): boolean {
	if (!comment.pendingEdit) return false;
	(comment as Record<string, unknown>)[field] = comment.pendingEdit.text;
	comment.isEdited = true;
	delete comment.pendingEdit;
	return true;
}

type AnnounceContext = WaitUntilContext & { env: unknown };

/** An announcement that fails is logged: the stored text stands. */
async function tell(commentId: string, send: () => Promise<unknown>): Promise<void> {
	try {
		await send();
	} catch (error) {
		logger.warn('[CommentEdits] An edit was not announced', { commentId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** The stored text of a video comment changed (its author's edit, or the approval of one that waited): told once, then. */
export async function announceVideoCommentEdit(c: AnnounceContext, videoId: string, parentCommentId: string | null, comment: StoredComment): Promise<void> {
	const channelId = comment.channelId ?? undefined;
	await tell(comment.id, () => new Queue((c.env as { queue?: unknown }).queue as never).send(MessageType.CommentEdit, {
		commentId: comment.id,
		videoId,
		userId: comment.userId,
		...(channelId ? { channelId } : {}),
		timestamp: new Date().toISOString(),
	}));
	scanInBackground(c as never, { surface: 'video_comment', event: 'edit', subjectId: comment.id, parentId: videoId, authorId: comment.userId, channelId, text: comment.text });
	if (comment.status === 'held') return;
	broadcastInBackground(c, `video:${videoId}`, 'comment_updated', {
		videoId,
		commentId: comment.id,
		parentCommentId,
		comment: { id: comment.id, text: comment.text, isEdited: comment.isEdited === true, dateModified: comment.dateModified || comment.dateCreated },
	});
}

/** As announceVideoCommentEdit, for a comment on a post (open pages of a post have no live comments). */
export async function announcePostCommentEdit(c: AnnounceContext, postChannelId: string, comment: PostComment): Promise<void> {
	await tell(comment.id, () => new Queue((c.env as { queue?: unknown }).queue as never).send(MessageType.PostCommentUpdated, {
		postId: comment.postId,
		commentId: comment.id,
		channelId: postChannelId,
		actor: { userId: comment.userId, channelId: comment.channelId && comment.channelId !== comment.userId ? comment.channelId : undefined },
		timestamp: comment.updatedAt,
	}));
	scanInBackground(c as never, { surface: 'post_comment', event: 'edit', subjectId: comment.id, parentId: comment.postId, authorId: comment.userId, channelId: postChannelId, text: comment.content });
}
