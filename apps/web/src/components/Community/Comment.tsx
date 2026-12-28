'use client';

import { logger } from '@/lib/logger-client';

import { useEffect, useState } from 'react';
import { COMMENT_REVIEWED_EVENT, PostComment, formatNumber, type CommentReviewedEvent } from '@al-ummah/shared-types';
import { useOptionalWebSocketSubscription } from '@/lib/websocket/WebSocketProvider';
import { cn } from '@/lib/utils';
import { formatRelativeTime } from '@/lib/format/videoMeta';
import Image from 'next/image';
import ReplyForm from './ReplyForm';
import {
  likePostComment,
  unlikePostComment,
  deletePostComment,
  updatePostComment,
  listCommentReplies,
  heartPostComment,
  unheartPostComment,
  pinPostComment,
  unpinPostComment,
} from '@/lib/api/post-comments';
import { useLanguage } from '@/hooks/useLanguage';
import Link from '@/components/common/AppLink';
import { userProfilePath } from '@/lib/user-url';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { channelLabel } from '@/lib/channel-name';
import { MenuButton } from '@/components/common/MenuButton';
import ReportContentButton from '@/components/moderation/ReportContentButton';
import { useAccountContext } from '@/hooks/multiAccountContext';
import { isOwnContent } from '@/lib/own-content';
import { useViewerBlocks } from '@/components/viewer-blocks/ViewerBlocksProvider';
import { Ban, Flag, MoreVertical, Pencil, Pin } from 'lucide-react';
import { Trash2 } from '@/components/ui/lucide-legacy-icons';
import { avatarInitial } from '@/lib/avatar-initial';
import { useViewerBlocksText } from '@/components/viewer-blocks/useViewerBlocksText';

interface CommentProps {
  comment: PostComment;
  postChannelId: string;
  postId: string;
  isRTL?: boolean;
  locale?: string;
  channelId?: string;
  userId?: string;
  isPostOwner?: boolean;
  onCommentUpdated?: (comment: PostComment) => void;
  /** `wasHeld`: it still waited for approval, so no public count drops */
  onCommentDeleted?: (commentId: string, wasHeld?: boolean) => void;
  onReplyCreated?: (reply: PostComment) => void;
  /** The identity the viewer acts as (its avatar and name), shown on the reply form */
  viewerAvatar?: string;
  viewerName?: string;
}


export default function Comment({
  comment,
  postChannelId,
  postId,
  isRTL = false,
  locale = 'en',
  channelId,
  userId,
  isPostOwner = false,
  onCommentUpdated,
  onCommentDeleted,
  onReplyCreated,
  viewerAvatar,
  viewerName = '',
}: CommentProps) {
  const { t, lang } = useLanguage();
  const blockText = useViewerBlocksText();
  const { isBlocked, requestBlock } = useViewerBlocks();
  const blockedAuthor = !comment.deletedAt && isBlocked({ channelId: comment.channelId, userId: comment.userId });
  // The only way to a user's profile: their name on a comment they posted as themselves
  const authorHref = comment.userHandle && !comment.deletedAt ? userProfilePath(lang, comment.userHandle) : undefined;
  // The page language's name when the channel has one (#1610)
  const authorName = channelLabel({ channelName: comment.userDisplayName, channelNameLocalized: comment.userDisplayNameLocalized }, lang) || comment.userDisplayName;
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [liked, setLiked] = useState(Boolean(comment.isLikedByViewer));
  const [likes, setLikes] = useState(comment.likes);
  const [showReplyForm, setShowReplyForm] = useState(false);
  const [showReplies, setShowReplies] = useState(false);
  const [replies, setReplies] = useState<PostComment[]>([]);
  const [repliesCount, setRepliesCount] = useState(comment.repliesCount);
  const [loadingReplies, setLoadingReplies] = useState(false);
  const [repliesCursor, setRepliesCursor] = useState<string | undefined>();
  const [hasMoreReplies, setHasMoreReplies] = useState(comment.repliesCount > 0);
  const [isEditing, setIsEditing] = useState(false);
  const [editContent, setEditContent] = useState(comment.content);
  const [hearted, setHearted] = useState(comment.isHeartedByCreator);
  const [pinned, setPinned] = useState(comment.isPinned);
  const [reportOpen, setReportOpen] = useState(false);
  // The viewer just posted a reply that waits for the channel's approval
  const [replyHeldNotice, setReplyHeldNotice] = useState(false);

  // Pinning another comment unpins this one in the parent list; keep local state in sync.
  useEffect(() => {
    setPinned(comment.isPinned);
  }, [comment.isPinned]);

  const isOwner = userId === comment.userId;
  // The channel approved the viewer's waiting text, or kept the current one: their open page follows
  useOptionalWebSocketSubscription(userId && isOwner ? `user:${userId}` : '', (data) => {
    const review = data as (Partial<CommentReviewedEvent> & { type?: string }) | null;
    if (review?.type !== COMMENT_REVIEWED_EVENT || review.kind !== 'post' || review.commentId !== comment.id || !review.comment) return;
    onCommentUpdated?.({ ...comment, content: review.comment.text, isEdited: review.comment.isEdited, isHeld: undefined, isEditHeld: undefined });
  });
  // The viewer's own: theirs, or written by a channel they manage. No Report or Block on it (lib/own-content)
  const viewerChannels = useAccountContext()?.user?.channels;
  const isOwn = isOwner || isOwnContent({ id: userId, channels: viewerChannels }, { userId: comment.userId, channelId: comment.channelId });
  // The shared relative time, like the post card above it («قبل ساعتين», "2 hours ago")
  const timeAgo = formatRelativeTime(comment.createdAt, isRTL ? 'ar' : 'en');

  const handleLike = async () => {
    if (!userId) return;

    const previousLiked = liked;
    const previousLikes = likes;

    setLiked(!liked);
    setLikes(liked ? likes - 1 : likes + 1);

    try {
      const result = liked
        ? await unlikePostComment(postChannelId, postId, comment.id, { channelId })
        : await likePostComment(postChannelId, postId, comment.id, { channelId });

      if (result) {
        setLikes(result.totalLikes);
        setLiked(result.liked);
      } else {
        setLiked(previousLiked);
        setLikes(previousLikes);
      }
    } catch (error) {
      logger.error('Failed to toggle like:', error);
      setLiked(previousLiked);
      setLikes(previousLikes);
    }
  };

  const handleLoadReplies = async () => {
    if (comment.parentCommentId) return;

    setLoadingReplies(true);
    try {
      const result = await listCommentReplies(postChannelId, postId, comment.id, {
        limit: 10,
        cursor: repliesCursor,
      });

      if (result?.success) {
        setReplies((prev) => [...prev, ...result.comments]);
        setRepliesCursor(result.pagination.cursor);
        setHasMoreReplies(result.pagination.hasNext);
        setShowReplies(true);
      }
    } catch (error) {
      logger.error('Failed to load replies:', error);
    } finally {
      setLoadingReplies(false);
    }
  };

  const handleReplyCreated = (reply: PostComment) => {
    setReplies((prev) => [...prev, reply]);
    setRepliesCount((prev) => prev + 1);
    setReplyHeldNotice(!!reply.isHeld);
    setShowReplyForm(false);
    setShowReplies(true);
    if (onReplyCreated) {
      onReplyCreated(reply);
    }
  };

  // A deleted reply leaves this thread; the post's total is the parent's
  const handleReplyDeleted = (replyId: string, wasHeld?: boolean) => {
    setReplies((prev) => prev.filter((reply) => reply.id !== replyId));
    setRepliesCount((prev) => Math.max(0, prev - 1));
    onCommentDeleted?.(replyId, wasHeld);
  };

  const handleReplyUpdated = (updated: PostComment) => {
    // Approved while the page was open: the post's total has it now
    if (!updated.isHeld && replies.some((reply) => reply.id === updated.id && reply.isHeld)) {
      setReplyHeldNotice(false);
      onReplyCreated?.(updated);
    }
    setReplies((prev) => prev.map((reply) => (reply.id === updated.id ? updated : reply)));
  };

  const handleEdit = () => {
    setEditContent(comment.content);
    setIsEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!userId || !editContent.trim()) return;

    try {
      const result = await updatePostComment(
        postChannelId,
        postId,
        comment.id,
        { content: editContent.trim() },
        { channelId }
      );

      if (result?.success && result.comment) {
        setIsEditing(false);
        if (onCommentUpdated) {
          onCommentUpdated(result.comment);
        }
      }
    } catch (error) {
      logger.error('Failed to update comment:', error);
    }
  };

  const handleCancelEdit = () => {
    setEditContent(comment.content);
    setIsEditing(false);
  };

  const handleDelete = async () => {
    if (!userId) return;
    const confirmed = await confirm({
      title: t.confirmDialog.deleteCommentTitle,
      description: t.confirmDialog.deleteCommentBody,
      confirmLabel: t.common.delete,
      testId: 'post-comment-delete-dialog',
    });
    if (!confirmed) return;

    try {
      const result = await deletePostComment(postChannelId, postId, comment.id, { channelId });

      if (result?.success) {
        if (onCommentDeleted) {
          onCommentDeleted(comment.id, !!comment.isHeld);
        }
      }
    } catch (error) {
      logger.error('Failed to delete comment:', error);
    }
  };

  const handleHeart = async () => {
    if (!isPostOwner || !channelId || !userId) return;

    try {
      const result = hearted
        ? await unheartPostComment(postChannelId, postId, comment.id, { channelId })
        : await heartPostComment(postChannelId, postId, comment.id, { channelId });

      if (result?.success) {
        setHearted(result.hearted);
      }
    } catch (error) {
      logger.error('[Comment] Failed to toggle comment heart', { commentId: comment.id, error });
    }
  };

  const handlePin = async () => {
    if (!isPostOwner || !channelId || !userId) return;

    try {
      const result = pinned
        ? await unpinPostComment(postChannelId, postId, comment.id, { channelId })
        : await pinPostComment(postChannelId, postId, comment.id, { channelId });

      if (result?.success) {
        setPinned(result.pinned);
        if (onCommentUpdated) {
          onCommentUpdated({ ...comment, isPinned: result.pinned });
        }
      }
    } catch (error) {
      logger.error('[Comment] Failed to toggle comment pin', { commentId: comment.id, error });
    }
  };

  if (comment.deletedAt && repliesCount === 0) {
    return null;
  }

  // Written by a channel or a person the viewer blocked: not shown, replies included (wiki AUN-VIEWER-BLOCKS)
  if (!isOwner && blockedAuthor) return null;

  return (
    <div className={cn('flex gap-3')}>
      {confirmDialog}
      {/* Avatar */}
      <div className="relative w-10 h-10 flex-shrink-0">
        {authorHref && (
          // Pointer-only second target; the name is the link for keyboards and screen readers
          <Link href={authorHref} tabIndex={-1} aria-hidden="true" className="absolute inset-0 z-10 rounded-full" data-testid="post-comment-author-avatar-link" />
        )}
        {comment.userAvatarUrl && !comment.deletedAt ? (
          <Image
            src={comment.userAvatarUrl}
            alt={authorHref ? '' : authorName}
            fill
            className="rounded-full object-cover"
          />
        ) : (
          <div className="w-full h-full rounded-full bg-gray-400 dark:bg-gray-600 flex items-center justify-center text-white font-bold text-sm">
            {comment.deletedAt ? '?' : avatarInitial(authorName)}
          </div>
        )}
        {comment.channelVerified && !comment.deletedAt && (
          <div className={cn('absolute -bottom-1 bg-white dark:bg-gray-800 rounded-full p-0.5', isRTL ? '-left-1' : '-right-1')}>
            <svg className="w-3 h-3 text-blue-500" fill="currentColor" viewBox="0 0 20 20">
              <path
                fillRule="evenodd"
                d="M6.267 3.455a3.066 3.066 0 001.745-.723 3.066 3.066 0 013.976 0 3.066 3.066 0 001.745.723 3.066 3.066 0 012.812 2.812c.051.643.304 1.254.723 1.745a3.066 3.066 0 010 3.976 3.066 3.066 0 00-.723 1.745 3.066 3.066 0 01-2.812 2.812 3.066 3.066 0 00-1.745.723 3.066 3.066 0 01-3.976 0 3.066 3.066 0 00-1.745-.723 3.066 3.066 0 01-2.812-2.812 3.066 3.066 0 00-.723-1.745 3.066 3.066 0 010-3.976 3.066 3.066 0 00.723-1.745 3.066 3.066 0 012.812-2.812zm7.44 5.252a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
                clipRule="evenodd"
              />
            </svg>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 min-w-0">
        {/* Header */}
        <div className={cn('flex items-start gap-2')}>
          <div className={cn('flex-1')}>
            <div className={cn('flex items-center gap-2 flex-wrap')}>
              <span className="font-medium text-gray-900 dark:text-gray-100">
                {comment.deletedAt
                  ? (isRTL ? '[محذوف]' : '[deleted]')
                  : authorHref
                    ? <Link href={authorHref} className="hover:underline" data-testid="post-comment-author-link"><bdi>{authorName}</bdi></Link>
                    : <bdi>{authorName}</bdi>}
              </span>
              {pinned && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">
                  <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                    <path d="M10 2a1 1 0 011 1v1.323l3.954 1.582 1.599-.8a1 1 0 01.894 1.79l-1.233.616 1.738 5.42a1 1 0 01-.285 1.05A3.989 3.989 0 0115 15a3.989 3.989 0 01-2.667-1.019 1 1 0 01-.285-1.05l1.738-5.42-1.233-.617a1 1 0 01.894-1.788l1.599.799L11 4.323V3a1 1 0 011-1h-2z" />
                  </svg>
                  {t.community.pinned}
                </span>
              )}
              <span className="text-sm text-gray-500 dark:text-gray-400">{timeAgo}</span>
              {comment.isEdited && (
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  ({isRTL ? 'معدل' : 'edited'})
                </span>
              )}
              {comment.isHeld && (
                <span className="text-xs px-2 py-0.5 rounded bg-brand-soft text-brand-ink dark:bg-brand-soft dark:text-brand-ink" data-testid="post-comment-held">
                  {t.comments.heldBadge}
                </span>
              )}
              {comment.isEditHeld && (
                <span className="text-xs px-2 py-0.5 rounded bg-brand-soft text-brand-ink dark:bg-brand-soft dark:text-brand-ink" data-testid="post-comment-edit-held">
                  {t.comments.editHeldBadge}
                </span>
              )}
            </div>
          </div>

          {/* Menu: the shared menu (keyboard, on-screen placement below the button, frosted panel) */}
          {!comment.deletedAt && (isOwner || isPostOwner || !!userId) && (
            <>
              <MenuButton
                label={isRTL ? 'إجراءات التعليق' : 'Comment actions'}
                testId="comment-actions"
                buttonClassName="p-1 rounded-full hover:bg-[color-mix(in_srgb,currentColor_8%,transparent)]"
                items={[
                  ...(isOwner ? [{ id: 'edit', label: isRTL ? 'تعديل' : 'Edit', icon: <Pencil className="w-4 h-4" />, testId: 'comment-edit', onSelect: handleEdit }] : []),
                  ...(isPostOwner && !comment.parentCommentId
                    ? [{ id: 'pin', label: pinned ? t.community.unpinComment : t.community.pinComment, icon: <Pin className="w-4 h-4" />, testId: 'comment-pin', onSelect: handlePin }]
                    : []),
                  ...((isOwner || isPostOwner)
                    ? [{ id: 'delete', label: isRTL ? 'حذف' : 'Delete', icon: <Trash2 className="w-4 h-4" />, danger: true, testId: 'comment-delete', onSelect: handleDelete }]
                    : []),
                  ...(userId && !isOwn
                    ? [{ id: 'report', label: t.reportContent.report, icon: <Flag className="w-4 h-4" />, testId: 'comment-report', onSelect: () => setReportOpen(true) }]
                    : []),
                  // Posted as a channel: block the channel; posted as themselves: block the person
                  ...(userId && !isOwn
                    ? [{
                        id: 'block',
                        label: comment.channelId ? blockText.blockChannel : blockText.blockPerson,
                        icon: <Ban className="w-4 h-4" />,
                        testId: 'comment-block',
                        onSelect: () => void requestBlock(comment.channelId ? { kind: 'channel', id: comment.channelId, name: authorName } : { kind: 'user', id: comment.userId, name: authorName }),
                      }]
                    : []),
                ]}
              >
                <MoreVertical className="w-5 h-5 text-[var(--fanous-color-text-secondary)]" aria-hidden="true" />
              </MenuButton>
              {userId && !isOwn && (
                <ReportContentButton
                  contentType="comment"
                  contentId={comment.id}
                  contentTitle={authorName}
                  open={reportOpen}
                  onOpenChange={setReportOpen}
                  hideTrigger
                />
              )}
            </>
          )}
        </div>

        {/* Comment Content */}
        {isEditing ? (
          <div className="mt-2">
            <textarea
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
              className={cn('w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100')}
              rows={3}
            />
            <div className={cn('flex gap-2 mt-2')}>
              <button onClick={handleCancelEdit} className="px-3 py-1 rounded-full text-sm hover:bg-gray-100 dark:hover:bg-gray-700">
                {isRTL ? 'إلغاء' : 'Cancel'}
              </button>
              <button onClick={handleSaveEdit} className="px-3 py-1 rounded-full text-sm bg-blue-600 text-white hover:bg-blue-700">
                {isRTL ? 'حفظ' : 'Save'}
              </button>
            </div>
          </div>
        ) : (
          /* Balanced (no «هل» left hanging at a line's end) and lined up with the page, like Studio's comments:
             a comment in the other script keeps its own direction (dir=auto) but starts where the page's lines start */
          <p className="mt-1 text-gray-900 dark:text-gray-100 whitespace-pre-wrap break-words text-left [text-wrap:balance] [html[dir=rtl]_&]:text-right" dir={comment.deletedAt ? undefined : 'auto'}>
            {comment.deletedAt ? (isRTL ? '[تم حذف هذا التعليق]' : '[This comment has been deleted]') : comment.content}
          </p>
        )}

        {comment.isEditHeld && !isEditing && (
          <p role="status" className="mt-1 text-sm text-muted-foreground" data-testid="post-comment-edit-held-notice">{t.comments.editHeldNotice}</p>
        )}

        {/* Action Buttons: none while the comment waits for approval, as on videos */}
        {!comment.deletedAt && !comment.isHeld && (
          <div className={cn('flex items-center gap-4 mt-2')}>
            {/* Like Button. No "text-blue-" in the idle class, even under group-hover: the theme bridge paints any
                class containing it in the link colour, so the idle icon was always amber (AUDIT-2 item 19) */}
            <button onClick={handleLike} disabled={!userId} aria-label={isRTL ? 'أعجبني' : 'Like'} aria-pressed={liked} className={cn('flex items-center gap-1 group')}>
              <svg className={cn('w-4 h-4', liked ? 'text-blue-600 dark:text-blue-400 fill-current' : 'text-[var(--fanous-color-text-muted)] group-hover:text-[var(--fanous-c-link-text)]')} fill={liked ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={liked ? 0 : 2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M14 10h4.764a2 2 0 011.789 2.894l-3.5 7A2 2 0 0115.263 21h-4.017c-.163 0-.326-.02-.485-.06L7 20m7-10V5a2 2 0 00-2-2h-.095c-.5 0-.905.405-.905.905 0 .714-.211 1.412-.608 2.006L7 11v9m7-10h-2M7 20H5a2 2 0 01-2-2v-6a2 2 0 012-2h2.5" />
              </svg>
              {likes > 0 && <span className={cn('text-xs', liked ? 'text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-gray-400')}>{formatNumber(isRTL ? 'ar' : 'en', likes)}</span>}
            </button>

            {/* Reply Button */}
            {!comment.parentCommentId && (
              <button onClick={() => setShowReplyForm(!showReplyForm)} className="text-xs font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-200">
                {isRTL ? 'رد' : 'Reply'}
              </button>
            )}

            {/* Heart from Creator */}
            {isPostOwner && (
              <button
                onClick={handleHeart}
                className={cn('flex items-center gap-1', hearted && 'text-red-500')}
                aria-label={hearted ? t.community.removeHeart : t.community.heartComment}
                aria-pressed={hearted}
              >
                <svg className="w-4 h-4" fill={hearted ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" />
                </svg>
              </button>
            )}

            {/* Creator Heart Badge */}
            {hearted && !isPostOwner && (
              <div className="flex items-center gap-1 text-red-500" title={t.community.heartedByCreator} aria-label={t.community.heartedByCreator}>
                <svg className="w-4 h-4 fill-current" viewBox="0 0 24 24">
                  <path d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" />
                </svg>
              </div>
            )}
          </div>
        )}

        {/* Show Replies Button */}
        {!comment.parentCommentId && repliesCount > 0 && !showReplies && (
          <button onClick={handleLoadReplies} disabled={loadingReplies} className={cn('flex items-center gap-2 mt-3 text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300')}>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
            {loadingReplies
              ? isRTL
                ? 'جارٍ التحميل...'
                : 'Loading...'
              : isRTL
              ? `عرض ${formatNumber('ar', repliesCount)} ${repliesCount === 1 ? 'رد' : 'ردود'}`
              : `Show ${repliesCount} ${repliesCount === 1 ? 'reply' : 'replies'}`}
          </button>
        )}

        {/* Reply Form */}
        {showReplyForm && (
          <ReplyForm
            postChannelId={postChannelId}
            postId={postId}
            parentCommentId={comment.id}
            replyToUsername={authorName}
            userAvatar={viewerAvatar}
            userDisplayName={viewerName}
            isRTL={isRTL}
            locale={locale}
            channelId={channelId}
            userId={userId}
            onReplyCreated={handleReplyCreated}
            onCancel={() => setShowReplyForm(false)}
          />
        )}

        {/* A reply that waits for approval: the same notice as a new comment */}
        {replyHeldNotice && (
          <p className="mt-3 text-sm text-brand-ink dark:text-brand-ink" role="status" data-testid="post-reply-held-notice">{t.comments.heldNotice}</p>
        )}

        {/* Replies List */}
        {showReplies && replies.length > 0 && (
          <div className={cn('mt-4 space-y-4', isRTL ? 'mr-4' : 'ml-4')}>
            {replies.map((reply) => (
              <Comment
                key={reply.id}
                comment={reply}
                postChannelId={postChannelId}
                postId={postId}
                isRTL={isRTL}
                locale={locale}
                channelId={channelId}
                userId={userId}
                isPostOwner={isPostOwner}
                onCommentUpdated={handleReplyUpdated}
                onCommentDeleted={handleReplyDeleted}
                viewerAvatar={viewerAvatar}
                viewerName={viewerName}
              />
            ))}

            {/* Load More Replies */}
            {hasMoreReplies && (
              <button onClick={handleLoadReplies} disabled={loadingReplies} className="text-sm font-medium text-blue-600 dark:text-blue-400 hover:text-blue-700">
                {loadingReplies ? (isRTL ? 'جارٍ التحميل...' : 'Loading...') : isRTL ? 'المزيد من الردود' : 'Load more replies'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
