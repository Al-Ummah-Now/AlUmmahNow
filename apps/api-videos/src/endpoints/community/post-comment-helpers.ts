import { can, channelRoleOf, localizedDisplayNames, resolveDisplayName, type Channel, type CommunityPost, type NameFields, type PostComment } from '@al-ummah/shared-types';
import R2Repository from '../../lib/r2Repo';
import { openPost, type OpenPostEnv } from '../../lib/community-posts';
import { linkableUserHandle } from '../../lib/userHandles';
import { channelNamesByIds } from '../../lib/channelNames';

/**
 * Shared helpers for community post comment endpoints.
 *
 * R2 layout (community_posts bucket):
 * - posts/{channelId}/{postId}.json                          post
 * - comments/{postId}/top-level/{commentId}.json             top-level comment
 * - comments/{postId}/top-level/index.json                   top-level index (newest first)
 * - comments/{postId}/replies/{parentId}/{replyId}.json      reply
 * - comments/{postId}/replies/{parentId}/index.json          replies index (chronological)
 * - comments/{postId}/reply-parents/{replyId}.json           { parentCommentId } of a reply
 * - comments/{postId}/pinned.json                            { commentId } of the pinned comment
 * - comment-likes/{postId}/{commentId}/{userId}.json         like record
 */

export interface PinnedCommentPointer {
  commentId: string;
  pinnedAt: string;
}

export function topLevelCommentKey(postId: string, commentId: string): string {
  return `comments/${postId}/top-level/${commentId}.json`;
}

export function replyCommentKey(postId: string, parentCommentId: string, replyId: string): string {
  return `comments/${postId}/replies/${parentCommentId}/${replyId}.json`;
}

export function repliesIndexKey(postId: string, parentCommentId: string): string {
  return `comments/${postId}/replies/${parentCommentId}/index.json`;
}

/** Where a reply's parent is recorded, so a reply is found without listing (SCALABILITY-AUDIT AV-16). */
export function replyParentKey(postId: string, replyId: string): string {
  return `comments/${postId}/reply-parents/${replyId}.json`;
}

/** Records a reply's parent (create-only: a reply's parent never changes). */
export async function recordReplyParent(bucket: R2Bucket, postId: string, replyId: string, parentCommentId: string): Promise<void> {
  await bucket.put(replyParentKey(postId, replyId), JSON.stringify({ parentCommentId }), {
    httpMetadata: { contentType: 'application/json' },
    onlyIf: { etagDoesNotMatch: '*' },
  });
}

export function pinnedPointerKey(postId: string): string {
  return `comments/${postId}/pinned.json`;
}

export function commentLikeKey(postId: string, commentId: string, userId: string): string {
  return `comment-likes/${postId}/${commentId}/${userId}.json`;
}

/**
 * Find a comment by ID: the top-level key, then the reply's parent pointer
 * (two or three gets; SCALABILITY-AUDIT AV-16). Replies created before the
 * pointers existed are found once by listing the post's replies (every page),
 * and the pointer is written then, so the next lookup is direct.
 */
export async function findPostComment(
  bucket: R2Bucket,
  postId: string,
  commentId: string
): Promise<{ comment: PostComment | null; commentKey: string }> {
  const topKey = topLevelCommentKey(postId, commentId);
  const topObj = await bucket.get(topKey);
  if (topObj) {
    return { comment: await topObj.json<PostComment>(), commentKey: topKey };
  }

  const pointer = await bucket.get(replyParentKey(postId, commentId));
  if (pointer) {
    const { parentCommentId } = await pointer.json<{ parentCommentId?: string }>();
    if (parentCommentId) {
      const key = replyCommentKey(postId, parentCommentId, commentId);
      const replyObj = await bucket.get(key);
      return replyObj ? { comment: await replyObj.json<PostComment>(), commentKey: key } : { comment: null, commentKey: '' };
    }
  }

  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: `comments/${postId}/replies/`, cursor });
    const match = listed.objects.find((object) => object.key.endsWith(`/${commentId}.json`));
    if (match) {
      const replyObj = await bucket.get(match.key);
      if (replyObj) {
        const parentCommentId = match.key.slice(`comments/${postId}/replies/`.length).split('/')[0];
        await recordReplyParent(bucket, postId, commentId, parentCommentId).catch(() => undefined);
        return { comment: await replyObj.json<PostComment>(), commentKey: match.key };
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return { comment: null, commentKey: '' };
}

export type PostOwnerCheck =
  | { ok: true; post: CommunityPost }
  | { ok: false; status: 403 | 404; error: string };

/**
 * Load a post and verify the user may moderate its comments: the channel's
 * owner, or a member whose channel role grants `comment.moderate` (owner,
 * admin, moderator). Roles come from the channel record, never site roles.
 */
export async function loadPostForModeration(
  env: OpenPostEnv & { channels: R2Bucket },
  postChannelId: string,
  postId: string,
  userId: string
): Promise<PostOwnerCheck> {
  const opened = await openPost(env, postChannelId, postId, userId);
  if (!opened) {
    return { ok: false, status: 404, error: 'Post not found' };
  }
  const { post } = opened;

  const channelObj = await getChannelObject(env.channels, post.channelId);
  if (!channelObj) {
    return { ok: false, status: 404, error: 'Channel not found' };
  }
  const channel = await channelObj.json<Channel>();

  if (!can(channelRoleOf(channel as never, userId), 'comment.moderate')) {
    return {
      ok: false,
      status: 403,
      error: 'You may not moderate comments on this channel',
    };
  }

  return { ok: true, post };
}

/**
 * Prepare a stored comment for a list response: drops hidden comments and
 * deleted comments without replies, masks deleted comments that still have
 * replies, and normalises status flags that older records may lack.
 */
export function presentComment(comment: PostComment, viewerUserId?: string): PostComment | null {
  if (comment.isHidden) {
    return null;
  }
  // Removed by the channel: gone for everyone, its author included (restorable from Studio, #771)
  if (comment.removedBy === 'channel' && !comment.deletedAt) {
    return null;
  }
  // Held (for review, or silently for a channel block): only its author sees it
  if (comment.status === 'held' && !comment.deletedAt && (!viewerUserId || viewerUserId !== comment.userId)) {
    return null;
  }

  const isDeleted = Boolean(comment.isDeleted || comment.deletedAt);
  if (isDeleted && (comment.repliesCount || 0) === 0) {
    return null;
  }

  // Moderation bookkeeping stays server side; a held comment shows as a normal one to its author
  const { status: _status, heldBy: _heldBy, removedBy: _removedBy, removedAt: _removedAt, removedByUserId: _removedByUserId, removedCount: _removedCount, moderation: _moderation, ...visible } = comment;
  const normalised: PostComment = {
    ...visible,
    likes: comment.likes || 0,
    repliesCount: comment.repliesCount || 0,
    isPinned: Boolean(comment.isPinned),
    isHeartedByCreator: Boolean(comment.isHeartedByCreator),
    isEdited: Boolean(comment.isEdited),
  };

  if (isDeleted) {
    return {
      ...normalised,
      content: '[deleted]',
      userDisplayName: '[deleted]',
      userAvatarUrl: undefined,
    };
  }

  return normalised;
}

/**
 * The author's current names on post comments, per language (#1610, #1618). `userDisplayName` is the
 * stored copy from when the comment was written; this replaces it with the current default name and
 * adds `userDisplayNameLocalized` (en, ar) so an Arabic page shows the Arabic name:
 * - posted as a channel: the channel's names;
 * - posted as a person (channelId is the user id, or none): their names by the display-name rule.
 * A deleted comment keeps what it has, and so does an author that can't be read.
 */
export async function withAuthorNames(
  env: { channels?: R2Bucket; profiles?: R2Bucket },
  comments: PostComment[],
): Promise<PostComment[]> {
  const live = comments.filter((comment) => !comment.isDeleted && !comment.deletedAt);
  const asPerson = (comment: PostComment) => !comment.channelId || comment.channelId === comment.userId;
  const channelNames = await channelNamesByIds(env.channels, live.filter((comment) => !asPerson(comment)).map((comment) => comment.channelId));
  const people = new Map<string, NameFields | null>();
  if (env.profiles) {
    const repo = new R2Repository<NameFields>(env.profiles);
    await Promise.all([...new Set(live.filter(asPerson).map((comment) => comment.userId))].map(async (userId) => {
      people.set(userId, await repo.getObject(userId).catch(() => null));
    }));
  }
  return comments.map((comment) => {
    if (!live.includes(comment)) return comment;
    if (asPerson(comment)) {
      const profile = people.get(comment.userId);
      const name = profile ? resolveDisplayName(profile) : '';
      if (!name) return comment;
      const localized = localizedDisplayNames(profile);
      return { ...comment, userDisplayName: name, ...(Object.keys(localized).length ? { userDisplayNameLocalized: localized } : {}) };
    }
    const named = channelNames.get(comment.channelId!);
    if (!named) return comment;
    return {
      ...comment,
      userDisplayName: named.channelName || comment.userDisplayName,
      ...(named.channelNameLocalized ? { userDisplayNameLocalized: named.channelNameLocalized } : {}),
    };
  });
}

/**
 * Mark which comments the viewer has liked (adds isLikedByViewer).
 */
export async function withViewerLikes(
  bucket: R2Bucket,
  postId: string,
  comments: PostComment[],
  userId: string | undefined
): Promise<PostComment[]> {
  if (!userId) {
    return comments;
  }
  return Promise.all(
    comments.map(async (comment) => {
      const like = await bucket.head(commentLikeKey(postId, comment.id, userId));
      return { ...comment, isLikedByViewer: like !== null };
    })
  );
}

/**
 * Read a channel object. Channels are stored under their id (see channelCreate.ts);
 * the legacy `<id>/channel.json` key is still read for objects written by older code.
 */
export async function getChannelObject(bucket: R2Bucket, channelId: string): Promise<R2ObjectBody | null> {
  if (!channelId) return null;
  return (await bucket.get(channelId)) ?? (await bucket.get(`${channelId}/channel.json`));
}

/**
 * Adds `userHandle` (never stored) to comments the member posted as themselves (channelId is their
 * user id), so their name and avatar link to their public profile. Each distinct author's profile is
 * read once; a missing or unreadable profile just means no link.
 */
export async function withAuthorHandles<T extends PostComment>(profiles: R2Bucket | undefined, comments: T[]): Promise<T[]> {
  if (!profiles) return comments;
  const memberIds = [...new Set(comments.filter((cm) => cm.userId && cm.channelId === cm.userId && !cm.deletedAt).map((cm) => cm.userId))];
  if (memberIds.length === 0) return comments;
  const handles = new Map<string, string | undefined>();
  await Promise.all(memberIds.map(async (uid) => {
    const obj = await profiles.get(uid).catch(() => null);
    const profile = obj ? ((await obj.json().catch(() => null)) as { handle?: string; adminDeletion?: unknown } | null) : null;
    handles.set(uid, linkableUserHandle(profile));
  }));
  return comments.map((cm) => {
    const handle = cm.channelId === cm.userId && !cm.deletedAt ? handles.get(cm.userId) : undefined;
    return handle ? { ...cm, userHandle: handle } : cm;
  });
}
