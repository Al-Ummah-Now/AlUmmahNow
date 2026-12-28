'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { useCommentApproval } from '@/lib/comments/approval-policy';
import { cn } from '@/lib/utils';

/**
 * Shown to creators while every new comment on the site waits for its channel. `setting`: beside a
 * video's own comment choice, which stays as saved. `queue`: where the waiting comments are.
 */
export function CommentApprovalNote({ about, className }: { about: 'setting' | 'queue'; className?: string }) {
  const { t } = useLanguage();
  if (!useCommentApproval()) return null;
  return (
    <p
      role="note"
      className={cn('rounded-md border border-border bg-muted p-3 text-sm text-foreground', className)}
      data-testid="comment-approval-note"
    >
      {about === 'setting' ? t.comments.approvalSettingNote : t.comments.approvalQueueNote}
    </p>
  );
}
