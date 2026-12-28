'use client';

import { useLanguage } from '@/hooks/useLanguage';
import { cn } from '@/lib/utils';
import { collaborationTexts } from './strings';

/** Beside a comment's author: the video's channel (filled) or a channel named on it (outlined). */
export function CommentRoleBadge({ role }: { role: 'creator' | 'collaborator' }) {
  const text = collaborationTexts(useLanguage().lang);
  return (
    <span data-testid="comment-role" data-role={role}
      className={cn('shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium', role === 'creator' ? 'bg-brand-soft text-brand-ink' : 'text-foreground ring-1 ring-inset ring-border')}>
      {role === 'creator' ? text.creator : text.collaborator}
    </span>
  );
}
