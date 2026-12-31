import { charactersLeft, charactersMax, charactersOver } from '@/lib/format/characters';
import { logger } from '@/lib/logger-client';
import { PostComment } from "@al-ummah/shared-types";

import { useState, useRef, useEffect } from 'react';
import { cn } from '@/lib/utils';
import { ComposerAvatar } from '@/components/comments-shared/ComposerAvatar';
import { createPostComment } from '@/lib/api/post-comments';
import { useLanguage } from '@/hooks/useLanguage';
import { useHumanCheck } from '@/hooks/useHumanCheck';
import { useIdentityPending } from '@/hooks/multiAccountContext';

const MAX_COMMENT_LENGTH = 10000;
const SHOW_COUNTER_THRESHOLD = 500;

interface ReplyFormProps {
  postChannelId: string;
  postId: string;
  parentCommentId: string;
  replyToUsername: string;
  userAvatar?: string;
  userDisplayName: string;
  isRTL?: boolean;
  locale?: string;
  channelId?: string;
  userId?: string;
  onReplyCreated?: (reply: PostComment) => void;
  onCancel?: () => void;
}

export default function ReplyForm({
  postChannelId,
  postId,
  parentCommentId,
  replyToUsername,
  userAvatar,
  userDisplayName,
  isRTL = false,
  channelId,
  userId,
  onReplyCreated,
  onCancel,
}: ReplyFormProps) {
  const { t } = useLanguage();
  const { ensureHuman } = useHumanCheck();
  const identityPending = useIdentityPending();
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const remainingChars = MAX_COMMENT_LENGTH - content.length;
  const showCounter = remainingChars < SHOW_COUNTER_THRESHOLD;

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.focus();
    }
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!content.trim()) {
      setError(isRTL ? 'الرجاء إدخال رد' : 'Please enter a reply');
      return;
    }

    if (content.length > MAX_COMMENT_LENGTH) {
      setError(
        isRTL
          ? `الرد طويل جدًا (${charactersMax(true, MAX_COMMENT_LENGTH)})`
          : `Reply is too long (${MAX_COMMENT_LENGTH} characters max)`
      );
      return;
    }

    if (!userId) {
      setError(isRTL ? 'يجب تسجيل الدخول للرد' : 'You must be logged in to reply');
      return;
    }

    setLoading(true);

    try {
      // An account's first comment needs the Turnstile check (normally invisible)
      const human = await ensureHuman('comment');
      if (!human.ok) {
        setError(t.humanCheck.failed);
        return;
      }
      const result = await createPostComment(
        postChannelId,
        postId,
        {
          content: content.trim(),
          parentCommentId,
        },
        { channelId },
        human.token
      );

      if (result?.success && result.comment) {
        setContent('');
        if (onReplyCreated) {
          onReplyCreated(result.comment);
        }
      } else {
        setError(result && 'error' in result ? t.humanCheck.rateLimited : isRTL ? 'فشل نشر الرد' : 'Failed to post reply');
      }
    } catch (err) {
      logger.error('Failed to create reply:', err);
      setError(isRTL ? 'حدث خطأ أثناء نشر الرد' : 'An error occurred while posting your reply');
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = () => {
    setContent('');
    setError('');
    if (onCancel) {
      onCancel();
    }
  };

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newContent = e.target.value;
    if (newContent.length <= MAX_COMMENT_LENGTH) {
      setContent(newContent);
      setError('');
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      // No slab of its own: it sits on the card's shared surface (owner review); the page's dir
      // already mirrors the row, so no flex-row-reverse on top of it (that put the avatar at the end)
      className="mt-4 flex gap-3 rounded-lg border border-[var(--fanous-color-divider)] p-4"
    >
      {/* The identity you act as (header Acting as menu): its avatar only, named for screen readers */}
      <ComposerAvatar src={userAvatar} name={userDisplayName} as={channelId ? 'channel' : 'member'} />

      {/* Input Area */}
      <div className="flex-1">
        {/* Reply To Indicator */}
        <div className={cn('mb-2 text-sm text-gray-600 dark:text-gray-400')}>
          {isRTL ? (
            <>
              رد على <span className="font-medium text-blue-600 dark:text-blue-400">@{replyToUsername}</span>
            </>
          ) : (
            <>
              Replying to <span className="font-medium text-blue-600 dark:text-blue-400">@{replyToUsername}</span>
            </>
          )}
        </div>

        <div className="relative">
          <textarea
            ref={textareaRef}
            value={content}
            onChange={handleTextareaChange}
            placeholder={isRTL ? 'اكتب ردك...' : 'Write your reply...'}
            // The shared field (theme/system.css .f-input)
            className="f-input w-full resize-none py-2 text-start"
            rows={3}
            disabled={loading}
          />

          {/* Character Counter */}
          {showCounter && (
            <div
              className={cn(
                'absolute -bottom-5 text-xs',
                remainingChars < 0
                  ? 'text-red-600 dark:text-red-400'
                  : remainingChars < 100
                  ? 'text-brand-ink dark:text-brand-ink'
                  : 'text-gray-500 dark:text-gray-400',
                isRTL ? 'left-0' : 'right-0'
              )}
            >
              {remainingChars < 0 ? (
                <span className="font-semibold">
                  {charactersOver(isRTL, Math.abs(remainingChars))}
                </span>
              ) : (
                charactersLeft(isRTL, remainingChars)
              )}
            </div>
          )}
        </div>

        {/* Error Message */}
        {error && (
          <div className={cn('mt-2 text-sm text-red-600 dark:text-red-400')}>
            {error}
          </div>
        )}

        {/* Action Buttons */}
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={handleCancel}
            disabled={loading}
            className={cn(
              'px-3 py-1.5 rounded-full text-sm font-medium transition-colors',
              'text-gray-700 dark:text-gray-300',
              'hover:bg-gray-200 dark:hover:bg-gray-700',
              'aun-disabled-ghost disabled:cursor-not-allowed'
            )}
          >
            {isRTL ? 'إلغاء' : 'Cancel'}
          </button>

          <button
            type="submit"
            disabled={loading || identityPending || !content.trim() || remainingChars < 0 || !userId}
            className={cn(
              'px-3 py-1.5 rounded-full text-sm font-medium transition-colors',
              'bg-blue-600 text-white',
              'hover:bg-blue-700',
              'aun-disabled-primary disabled:cursor-not-allowed'
            )}
          >
            {loading ? (isRTL ? 'جارٍ النشر...' : 'Posting...') : isRTL ? 'رد' : 'Reply'}
          </button>
        </div>
      </div>
    </form>
  );
}
