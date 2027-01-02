/**
 * Video comment helpers
 *
 * Pure functions used by the comment endpoints. Comments are embedded in the
 * video object stored in R2, so listing/pagination happens in memory.
 */

import { waitingText } from './commentEdits';
import { linkableUserHandle } from './userHandles';
import { PUBLIC_DISLIKES_COUNT } from './reactions';
import { localizedChannelNames, localizedDisplayNames, resolveDisplayName, shownName, type NameFields, type PendingCommentEdit } from '@al-ummah/shared-types';

export interface StoredReaction {
	id: string;
	userId: string;
	channelId: string;
}

export interface StoredComment {
	id: string;
	userId: string;
	/** The channel it was posted as; null when the member commented as themselves (#1151) */
	channelId: string | null;
	videoId: string;
	text: string;
	dateCreated: string;
	dateModified?: string;
	likes?: StoredReaction[];
	dislikes?: StoredReaction[];
	replies?: unknown[];
	isEdited?: boolean;
	isDeleted?: boolean;
	isPinned?: boolean;
	isHidden?: boolean;
	/** Set on replies: id of the top-level comment (replies are one level deep) */
	parentCommentId?: string;
	/** 'held' while awaiting the video owner's review (comment settings = held) */
	status?: CommentStatus;
	/**
	 * 'moderation' when a moderator held it (Epic 28); the video owner cannot approve those.
	 * 'channel_block' when its author is blocked from the channel: seen only by them, never in Studio's Held tab.
	 */
	heldBy?: 'moderation' | 'channel_block';
	/** What held it when platform moderation took over; it goes back to that when released (shared-types liftModerationHold) */
	heldFrom?: 'channel' | 'channel_block';
	/** Its author's new text, which waits for the channel; `text` stays public until then (lib/commentEdits.ts) */
	pendingEdit?: PendingCommentEdit;
	/** The channel was told a new text waits (shared-types PostComment.editTold) */
	editTold?: boolean;
	/** Hearted by the video's channel (Studio Comments, #771) */
	isHearted?: boolean;
	/** Set when the video's channel removed it (soft: restorable for 90 days, then purged); its replies stay with it */
	removedBy?: 'channel';
	removedAt?: string;
	removedByUserId?: string;
	/** The last channel moderation action on it (audit: who, what, when) */
	moderation?: { action: string; userId: string; at: string };
}

export type CommentStatus = 'published' | 'held';

/** Per-video comment settings: on, held for review, off */
export const COMMENT_SETTINGS = ['on', 'held', 'off'] as const;
export type CommentSettings = typeof COMMENT_SETTINGS[number];

export function getCommentSettings(video: { commentSettings?: unknown } | null | undefined): CommentSettings {
	const value = video?.commentSettings;
	return value === 'held' || value === 'off' ? value : 'on';
}

export type CommentSort = 'top' | 'newest';

export function parseCommentSort(value: unknown): CommentSort {
	return value === 'top' ? 'top' : 'newest';
}

/** Who is looking at the comments: held comments are visible to their author and the video owner only. */
export interface CommentViewer {
	userId?: string | null;
	isVideoOwner?: boolean;
}

export interface CommentAuthor {
	userId: string;
	channelId: string | null;
	displayName: string;
	/** The name per language (en, ar) when the channel or person has localized names: a page shows its own language's, else displayName (#1610) */
	displayNameLocalized?: Record<string, string>;
	avatarUrl?: string;
	/** The member's public profile handle (/u/@handle); only on comments posted as the member, not as a channel */
	handle?: string;
}

/** Who wrote it, for the badge: the video's channel, or a channel credited on it (AUN-958, R21). */
export type CommentAuthorRole = 'creator' | 'collaborator';

export interface CommentListItem {
	id: string;
	userId: string;
	channelId: string | null;
	videoId: string;
	text: string;
	dateCreated: string;
	dateModified: string;
	likesCount: number;
	dislikesCount: number;
	repliesCount: number;
	isEdited: boolean;
	isDeleted: boolean;
	isPinned: boolean;
	isLiked: boolean;
	isDisliked: boolean;
	isHeld: boolean;
	/** Only for its author: `text` is their new text, which waits for approval; others see the earlier one */
	isEditHeld?: boolean;
	/** Only for who may approve it, while it waits: which text this is (sent back with the approval) */
	textVersion?: string;
	parentCommentId: string | null;
	author: CommentAuthor;
	/** Left out for everyone else, and while collaborations are off */
	authorRole?: CommentAuthorRole;
}

export interface CommentPage<T> {
	items: T[];
	nextCursor: string | null;
	total: number;
}

export const DEFAULT_COMMENT_PAGE_SIZE = 20;
export const MAX_COMMENT_PAGE_SIZE = 100;

/**
 * The public comment count of a video: top-level comments anyone may see.
 * Removed, hidden and held comments are not counted, so a channel's removal
 * lowers it and a restore brings it back.
 */
export function publicCommentsCount(comments: unknown): number {
	if (!Array.isArray(comments)) return 0;
	return (comments as StoredComment[]).filter((c) => !!c && c.isDeleted !== true && c.isHidden !== true && c.status !== 'held').length;
}

/** Comments that are soft-deleted or hidden by moderation are never listed. */
export function isCommentVisible(comment: StoredComment | null | undefined, viewer?: CommentViewer): boolean {
	if (!comment) return false;
	if (comment.isDeleted === true || comment.isHidden === true) return false;
	if (comment.status === 'held') {
		const isAuthor = !!viewer?.userId && viewer.userId === comment.userId;
		// A channel block is silent: only its author sees the comment, never the channel
		if (comment.heldBy === 'channel_block') return isAuthor;
		return !!viewer && (viewer.isVideoOwner === true || isAuthor);
	}
	return true;
}

/** Ranking for `top`: likes only, since comment dislikes are hidden and not counted (2026-11-12). */
function score(comment: StoredComment): number {
	return comment.likes?.length || 0;
}

/**
 * Order comments: pinned first, then by sort (`top` = most likes, ties newest
 * first; `newest` = newest first).
 */
export function sortComments<T extends StoredComment>(comments: T[], sort: CommentSort = 'newest'): T[] {
	return comments.slice().sort((a, b) => {
		if ((a.isPinned === true) !== (b.isPinned === true)) {
			return a.isPinned ? -1 : 1;
		}
		if (sort === 'top') {
			const diff = score(b) - score(a);
			if (diff !== 0) return diff;
		}
		return new Date(b.dateCreated).getTime() - new Date(a.dateCreated).getTime();
	});
}

function clampPage(limit: number, cursor?: string | null): { safeLimit: number; offset: number } {
	const safeLimit = Math.min(Math.max(1, Math.floor(limit) || DEFAULT_COMMENT_PAGE_SIZE), MAX_COMMENT_PAGE_SIZE);
	const parsedOffset = cursor ? parseInt(cursor, 10) : 0;
	const offset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
	return { safeLimit, offset };
}

/**
 * Sort visible comments and return one page. The cursor is the numeric offset
 * encoded as a string.
 */
export function paginateComments<T extends StoredComment>(
	comments: T[] | null | undefined,
	limit: number = DEFAULT_COMMENT_PAGE_SIZE,
	cursor?: string | null,
	sort: CommentSort = 'newest',
	viewer?: CommentViewer,
): CommentPage<T> {
	const { safeLimit, offset } = clampPage(limit, cursor);
	const sorted = sortComments((comments || []).filter((c) => isCommentVisible(c, viewer)), sort);

	const items = sorted.slice(offset, offset + safeLimit);
	const nextOffset = offset + items.length;

	return {
		items,
		nextCursor: nextOffset < sorted.length ? String(nextOffset) : null,
		total: sorted.length,
	};
}

/** Visible replies of a comment, oldest first (conversation order), paginated. */
export function paginateReplies<T extends StoredComment>(
	parent: StoredComment,
	limit: number = DEFAULT_COMMENT_PAGE_SIZE,
	cursor?: string | null,
	viewer?: CommentViewer,
): CommentPage<T> {
	const { safeLimit, offset } = clampPage(limit, cursor);
	const visible = ((parent.replies || []) as T[])
		.filter((r) => isCommentVisible(r, viewer))
		.sort((a, b) => new Date(a.dateCreated).getTime() - new Date(b.dateCreated).getTime());
	const items = visible.slice(offset, offset + safeLimit);
	const nextOffset = offset + items.length;
	return { items, nextCursor: nextOffset < visible.length ? String(nextOffset) : null, total: visible.length };
}

/** Find a top-level comment or a reply by id. */
export function findStoredComment<T extends StoredComment>(
	comments: T[] | null | undefined,
	commentId: string,
): { comment: T; parent: T | null } | null {
	for (const comment of comments || []) {
		if (comment.id === commentId) return { comment, parent: null };
		const reply = ((comment.replies || []) as T[]).find((r) => r && r.id === commentId);
		if (reply) return { comment: reply, parent: comment };
	}
	return null;
}

/** Remove a top-level comment or a reply by id. Returns true when something was removed. */
export function removeStoredComment<T extends StoredComment>(comments: T[], commentId: string): { comments: T[]; removed: boolean } {
	const filtered = comments.filter((c) => c.id !== commentId);
	if (filtered.length !== comments.length) return { comments: filtered, removed: true };
	let removed = false;
	for (const comment of filtered) {
		const replies = (comment.replies || []) as T[];
		const kept = replies.filter((r) => r && r.id !== commentId);
		if (kept.length !== replies.length) {
			comment.replies = kept;
			removed = true;
		}
	}
	return { comments: filtered, removed };
}

/**
 * Resolve the author block for a comment from its channel (preferred, since
 * comments are posted as a channel) and fall back to the user's profile.
 */
export function resolveCommentAuthor(
	comment: Pick<StoredComment, 'userId' | 'channelId'>,
	channel: { name?: string; nameLocalized?: Record<string, string | null | undefined> | null; avatarUrl?: string } | null | undefined,
	profile: (NameFields & { avatarUrl?: string; handle?: string; adminDeletion?: unknown }) | null | undefined,
	locale?: string,
): CommentAuthor {
	// The channel the comment was posted as, else the user's name (resolveDisplayName: display name, else first + last; never the email)
	const profileName = resolveDisplayName(profile, locale);

	// The same source's names per language: the channel's when it names the comment, else the person's
	const channelName = channel?.name && shownName(channel.name.trim());
	const localized = channelName ? localizedChannelNames(channel) : localizedDisplayNames(profile);

	return {
		userId: comment.userId,
		channelId: comment.channelId ?? null,
		displayName: channelName || profileName || '',
		...(Object.keys(localized).length ? { displayNameLocalized: localized } : {}),
		avatarUrl: channel?.avatarUrl || profile?.avatarUrl || undefined,
		// Posted as the member themselves: their name links to their public profile, if they have one
		...(!comment.channelId && linkableUserHandle(profile) ? { handle: linkableUserHandle(profile) } : {}),
	};
}

/** Who held, removed or restored a comment is for the moderators' own views. */
type CommentInternals = 'status' | 'heldBy' | 'heldFrom' | 'pendingEdit' | 'editTold' | 'removedBy' | 'removedAt' | 'removedByUserId' | 'moderation';

/**
 * A stored comment as it may leave the API in a public payload: without its
 * moderation notes, and with its dislikes (and its replies' dislikes) empty.
 * Comment dislikes are hidden (owner decision 2026-11-12); the stored data
 * is not changed. Who may see the comment is isCommentVisible's to say.
 */
export function publicComment<T extends StoredComment>(comment: T): Omit<T, CommentInternals> {
	const { status: _status, heldBy: _held, heldFrom: _from, pendingEdit: _edit, editTold: _told, removedBy: _by, removedAt: _at, removedByUserId: _user, moderation: _moderation, ...rest } = comment;
	return {
		...rest,
		...(Array.isArray(comment.dislikes) ? { dislikes: [] } : {}),
		...(Array.isArray(comment.replies)
			? { replies: (comment.replies as StoredComment[]).filter((reply) => isCommentVisible(reply)).map((reply) => publicComment(reply)) }
			: {}),
	} as Omit<T, CommentInternals>;
}

/** Build the API representation of a comment for a given viewer channel. */
export function toCommentListItem(
	comment: StoredComment,
	author: CommentAuthor,
	viewerChannelId?: string | null,
	viewer?: CommentViewer,
): CommentListItem {
	const likes = comment.likes || [];
	const ownEdit = viewer?.userId && viewer.userId === comment.userId ? comment.pendingEdit : undefined;
	return {
		id: comment.id,
		userId: comment.userId,
		channelId: comment.channelId ?? null,
		videoId: comment.videoId,
		text: ownEdit?.text ?? comment.text,
		dateCreated: comment.dateCreated,
		dateModified: comment.dateModified || comment.dateCreated,
		likesCount: likes.length,
		// Comment dislikes are hidden (owner decision 2026-11-12): never shown or counted
		dislikesCount: PUBLIC_DISLIKES_COUNT,
		repliesCount: ((comment.replies || []) as StoredComment[]).filter((r) => isCommentVisible(r, viewer)).length,
		isEdited: comment.isEdited === true,
		isDeleted: comment.isDeleted === true,
		isPinned: comment.isPinned === true,
		isLiked: !!viewerChannelId && likes.some((l) => l.channelId === viewerChannelId),
		isDisliked: false,
		// The blocked author is not told: their comment reads as published to them
		isHeld: comment.status === 'held' && comment.heldBy !== 'channel_block',
		...(ownEdit ? { isEditHeld: true } : {}),
		...(viewer?.isVideoOwner && comment.status === 'held' && !comment.heldBy ? { textVersion: waitingText(comment, 'text')?.textVersion } : {}),
		parentCommentId: comment.parentCommentId || null,
		author,
	};
}

/**
 * Toggle a reaction on a comment. Adding a like removes an existing dislike
 * from the same channel (and vice versa) so a channel holds at most one
 * reaction per comment. Returns whether the stored comment changed.
 * Comment dislikes are no longer added through the API (2026-11-12); liking
 * is how a member takes an old one back.
 */
export function applyCommentReaction(
	comment: StoredComment,
	reaction: 'like' | 'dislike',
	action: 'add' | 'remove',
	entry: StoredReaction & { entityId: string; dateCreated: string },
): boolean {
	comment.likes = comment.likes || [];
	comment.dislikes = comment.dislikes || [];
	const own = reaction === 'like' ? comment.likes : comment.dislikes;
	const opposite = reaction === 'like' ? comment.dislikes : comment.likes;
	const channelId = entry.channelId;

	if (action === 'remove') {
		const before = own.length;
		const filtered = own.filter((r) => r.channelId !== channelId);
		if (reaction === 'like') comment.likes = filtered; else comment.dislikes = filtered;
		return filtered.length !== before;
	}

	const oppositeFiltered = opposite.filter((r) => r.channelId !== channelId);
	const removedOpposite = oppositeFiltered.length !== opposite.length;
	if (reaction === 'like') comment.dislikes = oppositeFiltered; else comment.likes = oppositeFiltered;

	if (own.some((r) => r.channelId === channelId)) {
		return removedOpposite;
	}
	own.push(entry);
	return true;
}

/**
 * Accept both `text` (API schema) and `content` (shared-types
 * CommentCreateRequest used by the web client) and return trimmed text.
 */
export function normalizeCommentText(body: { text?: unknown; content?: unknown } | null | undefined): string {
	if (!body) return '';
	const raw = typeof body.text === 'string' && body.text.trim()
		? body.text
		: typeof body.content === 'string'
			? body.content
			: '';
	return raw.trim();
}

export const MAX_COMMENT_LENGTH = 10000;
