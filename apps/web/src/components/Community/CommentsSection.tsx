'use client';

import { ThemedSelectField } from '@/components/ui/ThemedSelectField';
import { logger } from '@/lib/logger-client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { PostComment, formatCountNoun } from '@al-ummah/shared-types';
import { useLanguage } from '@/hooks/useLanguage';
import { SignInToComment } from '@/components/comments-shared/SignInToComment';
import { cn } from '@/lib/utils';
import CommentForm from './CommentForm';
import Comment from './Comment';
import { listPostComments } from '@/lib/api/post-comments';
import { useCommentApproval } from '@/lib/comments/approval-policy';

interface CommentsSectionProps {
  postChannelId: string;
  postId: string;
  postOwnerId: string;
  commentsCount: number;
  commentsEnabled: boolean;
  userAvatar?: string;
  userDisplayName?: string;
  isRTL?: boolean;
  locale?: string;
  channelId?: string;
  userId?: string;
}

type SortBy = 'top' | 'newest';

export default function CommentsSection({
  postChannelId,
  postId,
  postOwnerId,
  commentsCount,
  commentsEnabled,
  userAvatar,
  userDisplayName = 'Guest',
  isRTL = false,
  locale = 'en',
  channelId,
  userId,
}: CommentsSectionProps) {
  const { t, lang } = useLanguage();
  const [comments, setComments] = useState<PostComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>('top');
  // Cursor lives in a ref so loading a page does not re-trigger the initial-load effect
  const cursorRef = useRef<string | undefined>(undefined);
  const [hasMore, setHasMore] = useState(false);
  const [totalComments, setTotalComments] = useState(commentsCount);

  // The viewer just posted a comment that waits for the channel's approval
  const [heldNotice, setHeldNotice] = useState(false);
  const approvalRequired = useCommentApproval();

  const isPostOwner = userId === postOwnerId;

  const loadComments = useCallback(async (reset = false) => {
    if (reset) {
      setLoading(true);
      setComments([]);
      cursorRef.current = undefined;
    } else {
      setLoadingMore(true);
    }

    try {
      const result = await listPostComments(postChannelId, postId, {
        limit: 20,
        cursor: reset ? undefined : cursorRef.current,
        sortBy,
      });

      if (result?.success) {
        if (reset) {
          setComments(result.comments);
        } else {
          setComments((prev) => [...prev, ...result.comments]);
        }
        cursorRef.current = result.pagination.cursor;
        setHasMore(result.pagination.hasNext);
      }
    } catch (error) {
      logger.error('[CommentsSection] Failed to load comments', { postId, error });
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [postChannelId, postId, sortBy]);

  useEffect(() => {
    loadComments(true);
  }, [loadComments]);

  const handleCommentCreated = (comment: PostComment) => {
    setComments((prev) => [comment, ...prev]);
    setHeldNotice(!!comment.isHeld);
    // A comment that waits for approval is not in the public count
    if (!comment.isHeld) setTotalComments((prev) => prev + 1);
  };

  const handleCommentUpdated = (updatedComment: PostComment) => {
    // Approved while the page was open: it is in the public count now
    if (!updatedComment.isHeld && comments.some((c) => c.id === updatedComment.id && c.isHeld)) {
      setHeldNotice(false);
      setTotalComments((prev) => prev + 1);
    }
    setComments((prev) =>
      prev.map((c) => {
        if (c.id === updatedComment.id) {
          return updatedComment;
        }
        // Only one comment can be pinned per post
        return updatedComment.isPinned && c.isPinned ? { ...c, isPinned: false } : c;
      })
    );
  };

  const handleCommentDeleted = (commentId: string, wasHeld = false) => {
    setComments((prev) => prev.filter((c) => c.id !== commentId));
    if (!wasHeld) setTotalComments((prev) => prev - 1);
  };

  const handleReplyCreated = (reply: PostComment) => {
    if (!reply.isHeld) setTotalComments((prev) => prev + 1);
  };

  const handleSortChange = (newSort: SortBy) => {
    if (newSort !== sortBy) {
      setSortBy(newSort);
    }
  };

  // Find pinned comment
  const pinnedComment = comments.find((c) => c.isPinned && !c.parentCommentId);
  const regularComments = comments.filter((c) => !c.isPinned || c.parentCommentId);

  return (
    <div
      id={`post-${postId}-comments`}
      className={cn(
        // No fill of its own: the card's shared surface shows through (owner review; aun-surfaces)
        'border-t border-[var(--fanous-color-divider)] bg-transparent p-4',
        isRTL && 'text-right'
      )}
    >
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
          {/* The shared count grammar: «تعليق واحد», «تعليقان», «٣ تعليقات», «١١ تعليقًا» (#1622) */}
          {totalComments > 0 ? formatCountNoun(lang, totalComments, 'comment') : t.comments.title}
        </h3>

        {/* Sort Selector */}
        {comments.length > 0 && (
          <div className="flex items-center gap-2">
            <svg className="w-5 h-5 text-gray-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12" />
            </svg>
            <ThemedSelectField
              value={sortBy}
              onChange={(e) => handleSortChange(e.target.value as SortBy)}
              className={cn(
                'px-3 py-1.5 rounded-lg bg-transparent border border-gray-300 dark:border-gray-600',
                'text-sm font-medium text-gray-900 dark:text-gray-100',
                'focus:outline-none focus:ring-2 focus:ring-blue-500',
                'cursor-pointer'
              )}
            >
              <option value="top">{t.comments.sortTop}</option>
              <option value="newest">{t.comments.sortNewest}</option>
            </ThemedSelectField>
          </div>
        )}
      </div>

      {/* Comment Form: signed out, the watch page's sign-in prompt instead of a guest composer (#1622) */}
      {commentsEnabled && !userId && (
        <div className="mb-6">
          <SignInToComment testId="post-comments-sign-in" />
        </div>
      )}
      {commentsEnabled && userId && (
        <div className="mb-6 space-y-3">
          {approvalRequired && !isPostOwner && (
            <p className="text-sm text-[var(--fanous-color-text-secondary)]" data-testid="post-comments-held-info">{t.comments.postHeldForReviewInfo}</p>
          )}
          <CommentForm
            postChannelId={postChannelId}
            postId={postId}
            userAvatar={userAvatar}
            userDisplayName={userDisplayName}
            isRTL={isRTL}
            locale={locale}
            channelId={channelId}
            userId={userId}
            onCommentCreated={handleCommentCreated}
          />
          {heldNotice && (
            <p className="text-sm text-brand-ink dark:text-brand-ink" role="status" data-testid="post-comment-held-notice">{t.comments.heldNotice}</p>
          )}
        </div>
      )}

      {!commentsEnabled && (
        <div className={cn('text-center py-8 text-gray-500 dark:text-gray-400', isRTL && 'text-right')}>
          {t.comments.postCommentsOff}
        </div>
      )}

      {/* Loading Skeleton */}
      {loading && (
        <div className="space-y-6">
          {[1, 2, 3].map((i) => (
            <div key={i} className="flex animate-pulse gap-3">
              <div className="w-10 h-10 bg-gray-300 dark:bg-gray-600 rounded-full flex-shrink-0" />
              <div className="flex-1 space-y-2">
                <div className="h-4 bg-gray-300 dark:bg-gray-600 rounded w-1/4" />
                <div className="h-3 bg-gray-300 dark:bg-gray-600 rounded w-3/4" />
                <div className="h-3 bg-gray-300 dark:bg-gray-600 rounded w-1/2" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && comments.length === 0 && commentsEnabled && (
        <div className="text-center py-12">
          <svg
            className="w-16 h-16 mx-auto text-gray-300 dark:text-gray-600 mb-4"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
          <p className="text-gray-500 dark:text-gray-400 text-lg font-medium">
            {t.comments.beFirst}
          </p>
          <p className="text-gray-400 dark:text-gray-500 text-sm mt-1">
            {t.comments.shareThoughts}
          </p>
        </div>
      )}

      {/* Comments List */}
      {!loading && comments.length > 0 && (
        <div className="space-y-6">
          {/* Pinned Comment */}
          {pinnedComment && (
            <div className="pb-6 border-b border-gray-200 dark:border-gray-700">
              <Comment
                key={pinnedComment.id}
                comment={pinnedComment}
                postChannelId={postChannelId}
                postId={postId}
                isRTL={isRTL}
                locale={locale}
                channelId={channelId}
                userId={userId}
                isPostOwner={isPostOwner}
                viewerAvatar={userAvatar}
                viewerName={userDisplayName}
                onCommentUpdated={handleCommentUpdated}
                onCommentDeleted={handleCommentDeleted}
                onReplyCreated={handleReplyCreated}
              />
            </div>
          )}

          {/* Regular Comments */}
          {regularComments.map((comment) => (
            <Comment
              key={comment.id}
              comment={comment}
              postChannelId={postChannelId}
              postId={postId}
              isRTL={isRTL}
              locale={locale}
              channelId={channelId}
              userId={userId}
              isPostOwner={isPostOwner}
              viewerAvatar={userAvatar}
              viewerName={userDisplayName}
              onCommentUpdated={handleCommentUpdated}
              onCommentDeleted={handleCommentDeleted}
              onReplyCreated={handleReplyCreated}
            />
          ))}

          {/* Load More Button */}
          {hasMore && (
            <div className="flex justify-center pt-4">
              <button
                onClick={() => loadComments(false)}
                disabled={loadingMore}
                className={cn(
                  'px-6 py-2.5 rounded-full text-sm font-medium transition-colors',
                  'border-2 border-blue-600 text-blue-600',
                  'hover:bg-blue-50 dark:hover:bg-blue-900/20',
                  'aun-disabled-secondary disabled:cursor-not-allowed',
                  'flex items-center gap-2'
                )}
              >
                {loadingMore ? (
                  <>
                    <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                    </svg>
                    {t.comments.loading}
                  </>
                ) : (
                  <>
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                    </svg>
                    {t.comments.loadMore}
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
