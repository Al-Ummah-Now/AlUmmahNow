/**
 * Editing a comment where comments wait for approval (the site-wide switch, or a video that holds its comments).
 *
 * The approved text stays public and the new one is stored beside it (`pendingEdit`) until the channel approves
 * it, so a thread, its likes and its replies never leave the page over a corrected word. A comment that is not
 * public yet has nothing to keep: its text is replaced, and the whole comment waits as before.
 */
import { createHash } from 'node:crypto';
import { COMMENT_REVIEWED_EVENT, shownPostCommentText, type CommentReviewedEvent, type PendingCommentEdit, type PostComment, type WaitingCommentText } from '@al-ummah/shared-types';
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
	/** The channel was told a new text waits (shared-types PostComment.editTold) */
	editTold?: boolean;
}

/** Which text a moderator read: a cryptographic hash, so no other text can be given the same one. */
export const commentTextVersion = (shown: string): string => createHash('sha256').update(shown).digest('base64url').slice(0, 22);

/** The text an approval would publish, as it is shown; null when none waits for the channel. */
export function waitingText(comment: EditableComment & { text?: unknown; content?: unknown }, field: 'text' | 'content'): WaitingCommentText | null {
	const shown = (stored: unknown) => (field === 'content' ? shownPostCommentText(stored as string | undefined) : typeof stored === 'string' ? stored : '');
	const held = comment.status === 'held';
	if (!held && !comment.pendingEdit) return null;
	const text = shown(comment.pendingEdit?.text ?? comment[field]);
	return { text, ...(held ? {} : { publicText: shown(comment[field]) }), textVersion: commentTextVersion(text) };
}

/** Marks a public comment whose new text now waits; true the first time until the channel decides. Inside the conditional write, so two edits at once tell it once. */
export function firstWaitingEdit(comment: EditableComment & { isHidden?: unknown }): boolean {
	if (comment.editTold || comment.status === 'held' || comment.isHidden === true) return false;
	comment.editTold = true;
	return true;
}

/** Drops a waiting text and keeps the comment's own. False when none waits. */
export function dropPendingEdit(comment: EditableComment): boolean {
	if (!comment.pendingEdit) return false;
	delete comment.pendingEdit;
	delete comment.editTold;
	return true;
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
	dropPendingEdit(comment);
	delete comment.editTold;
	return 'published';
}

/** Makes the waiting text the comment's own (the channel approved it, or holds the whole comment). False when none waits. */
export function applyPendingEdit<K extends string>(comment: EditableComment & Partial<Record<K, unknown>>, field: K): boolean {
	if (!comment.pendingEdit) return false;
	(comment as Record<string, unknown>)[field] = comment.pendingEdit.text;
	comment.isEdited = true;
	return dropPendingEdit(comment);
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

/** The writer's open pages show the comment as the channel left it (kept as it was, or approved). */
export function tellWriterReviewed(c: WaitUntilContext, writerId: string, review: CommentReviewedEvent): void {
	broadcastInBackground(c, `user:${writerId}`, COMMENT_REVIEWED_EVENT, { ...review });
}

/** As announceVideoCommentEdit, for a comment on a post (only its writer's open pages follow live). */
export async function announcePostCommentEdit(c: AnnounceContext, postChannelId: string, comment: PostComment): Promise<void> {
	await tell(comment.id, () => new Queue((c.env as { queue?: unknown }).queue as never).send(MessageType.PostCommentUpdated, {
		postId: comment.postId,
		commentId: comment.id,
		channelId: postChannelId,
		actor: { userId: comment.userId, channelId: comment.channelId && comment.channelId !== comment.userId ? comment.channelId : undefined },
		timestamp: comment.updatedAt,
	}));
	scanInBackground(c as never, { surface: 'post_comment', event: 'edit', subjectId: comment.id, parentId: comment.postId, authorId: comment.userId, channelId: postChannelId, text: shownPostCommentText(comment.content) });
}
