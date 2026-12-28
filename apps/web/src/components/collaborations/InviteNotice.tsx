'use client';

import { Users } from 'lucide-react';
import Link from '@/components/common/AppLink';
import { useLanguage } from '@/hooks/useLanguage';
import type { InviteOutcome } from '@/lib/collaborations/api';
import { collaborationTexts } from './strings';

export interface InviteResult { videoId: string; channelId: string; outcome: InviteOutcome }

/** On the upload page: the channels chosen as collaborators were not all invited. The video's details show which, and invite again. */
export function InviteNotice({ result }: { result: InviteResult | null }) {
  const { lang } = useLanguage();
  if (!result || result.outcome === 'invited') return null;
  const text = collaborationTexts(lang);
  const href = `/${lang}/studio/${encodeURIComponent(result.channelId)}/content/videos/${encodeURIComponent(result.videoId)}/edit`;
  return (
    <p role="status" data-testid="collab-invite-notice" data-outcome={result.outcome} className="mb-6 flex flex-wrap items-center gap-x-3 rounded-lg border border-[var(--fanous-color-accent)] bg-[var(--fanous-color-surface-raised)] px-3 py-1 text-sm text-[var(--fanous-color-text-primary)]">
      <Users className="size-4 shrink-0 text-[var(--fanous-color-accent)]" aria-hidden="true" />
      <span className="py-2">{result.outcome === 'refused' ? text.uploadRefused : text.uploadFailed}</span>
      <Link href={href} target="_blank" className="inline-flex min-h-11 items-center font-medium underline">{text.openVideo}</Link>
    </p>
  );
}
