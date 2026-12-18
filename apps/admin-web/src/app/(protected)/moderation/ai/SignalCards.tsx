/**
 * The signals list on phones (below sm): one stacked card per signal instead of the table, so nothing
 * scrolls sideways and Restore is always in view. Category and score, then decision and language, then
 * what was checked and when, then Review and Restore as full-width buttons. The desktop table is unchanged.
 *
 * The list carries no original text (the signal page reads it from the item itself); the excerpt is the
 * reviewers' English machine translation while it is kept, else the kind of item.
 */
import type { ReactNode } from 'react';
import Link from '@/components/AppLink';
import { LocalTime } from '@/components/LocalTime';
import { Tip } from '@/components/help/Tip';
import { secondaryButtonClass } from '@/components/ui';
import { translateDynamic, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { formatFixed, type ModerationSignal } from '@al-ummah/shared-types';

export function SignalCards({
  signals,
  t,
  locale,
  restore,
}: {
  signals: readonly ModerationSignal[];
  t: Translator;
  locale: Locale;
  /** The Restore control for a signal the AI hid that nobody restored yet (the page passes the API-wired one) */
  restore: (signalId: string) => ReactNode;
}) {
  return (
    <ul className="space-y-3 sm:hidden" aria-label={t('ai.tableCaption')} data-testid="ai-cards">
      {signals.map((s) => {
        const restorable = s.decision === 'hide' && s.handled_action !== 'restore';
        return (
          <li key={s.id} className="rounded-lg border border-border bg-surface p-4" data-testid="ai-card" data-signal-id={s.id} data-decision={s.decision}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 font-medium text-fg">{s.top_category ? translateDynamic(t, 'aiCategory', s.top_category) : '—'}</span>
              <span className="shrink-0 text-fg-muted" dir="ltr" data-testid="ai-card-score">{s.top_score === null ? '—' : formatFixed(locale, s.top_score, 2)}</span>
            </div>
            <p className="mt-1 text-sm text-fg-muted">
              {s.decision === 'hide' ? (
                <Tip help="moderation.ai-auto-hidden" className="font-medium text-fg" data-testid="ai-row-auto-hidden">
                  {t('ai.autoHidden')}
                </Tip>
              ) : (
                <span>{translateDynamic(t, 'aiDecision', s.decision)}</span>
              )}
              {t('common.sep')}
              {s.language ? translateDynamic(t, 'aiLanguage', s.language) : '—'}
            </p>
            {s.skip_reason && <p className="mt-1 text-xs text-fg-subtle">{translateDynamic(t, 'aiSkip', s.skip_reason)}</p>}
            {s.translation && (
              <p className="mt-2 line-clamp-2 text-sm text-fg" dir="ltr" lang="en" data-testid="ai-card-excerpt">
                {s.translation}
              </p>
            )}
            <p className="mt-2 text-xs text-fg-subtle">
              {[translateDynamic(t, 'aiSurface', s.surface), translateDynamic(t, 'aiReview', s.review_status)].join(t('common.sep'))}
              {t('common.sep')}
              <LocalTime value={s.created_at} withTime />
            </p>
            <div className="mt-3 grid gap-2">
              <Link href={`/moderation/ai/${encodeURIComponent(s.id)}`} className={`${secondaryButtonClass} w-full justify-center text-center`} aria-label={t('ai.viewSignal', { id: s.id.slice(0, 8) })} data-testid="ai-card-review">
                {t('ai.view')}
              </Link>
              {restorable && restore(s.id)}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
