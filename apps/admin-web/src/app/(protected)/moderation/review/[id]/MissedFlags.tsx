'use client';

/**
 * "Something was missed": what the reviewer saw or heard that the check did not find, with its time taken from the
 * player. It can be said with no findings at all. Child safety is not in the list: it has its own way (docs/specs/
 * CSAM-RESPONSE.md), which the form points to.
 */
import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { REVIEW_MISSED_CATEGORIES, type ReviewMissedCategory, type ReviewMissedView } from '@al-ummah/shared-types';
import { markReviewClean, removeMissed, saveMissed, type ReviewDetailView } from '@/lib/api/review';
import { LEAD_MS } from '@/lib/review-flags';
import { findingCategoryLabel } from '@/lib/review-labels';
import { reviewName } from '@/lib/review-names';
import { useLanguage } from '@/i18n/I18nProvider';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { Select } from '@/components/select/Select';
import Link from '@/components/AppLink';
import { ErrorAlert, fieldClass, linkClass, primaryButtonClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger-client';
import { clock } from './FlagCard';

interface Props {
  reviewId: string;
  missed: readonly ReviewMissedView[];
  /** The player's position now; absent where nothing plays (a picture) */
  position?: (() => number | null) | undefined;
  onPlay?: ((ms: number) => void) | undefined;
  /** Super admins: the page that opens a child safety case, filled in for this item */
  childSafetyHref: string | null;
  /** On something the check let through: who said that nothing was missed. Undefined where that cannot be said */
  clean?: ReviewDetailView['clean'];
  /** More to do with the whole list, beside the button */
  children?: React.ReactNode;
}

type Draft = { id?: string; category: ReviewMissedCategory | ''; atMs: number | null; note: string };

export function MissedFlags({ reviewId, missed, position, onPlay, childSafetyHref, clean, children }: Props) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const id = useId();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cleanName = clean && !clean.answered_by_me ? reviewName(clean, 'answered_by_name', locale) : null;

  const send = async (run: () => ReturnType<typeof removeMissed>) => {
    setBusy(true);
    setError(null);
    const r = await run();
    setBusy(false);
    if (!r.ok) {
      logger.warn('[review] What was missed was not saved', { reviewId, status: r.status });
      setError(t(r.status === 409 ? 'review.missed.tooMany' : 'review.missed.failed'));
      return;
    }
    setDraft(null);
    router.refresh();
  };

  return (
    <div className="space-y-4" data-testid="review-missed">
      {clean && (
        <p role="status" className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded border border-border bg-surface-2 p-3 text-sm text-fg" data-help-exempt="a whole sentence inside the card, which has its own help" data-testid="review-clean-said">
          <span>{cleanName ? fillNodes(t('review.missed.nothingBy'), { name: <bdi>{cleanName}</bdi>, time: <LocalTime value={clean.answered_at} withTime /> }) : fillNodes(t('review.missed.nothingAt'), { time: <LocalTime value={clean.answered_at} withTime /> })}</span>
          <button type="button" disabled={busy} onClick={() => void send(() => markReviewClean(reviewId, false))} className={`${linkClass} min-h-11 sm:min-h-0`} data-testid="review-clean-undo">{t('review.missed.takeBack')}</button>
        </p>
      )}
      {error && <ErrorAlert testId="review-missed-error">{error}</ErrorAlert>}
      {!draft ? (
        <div className="flex flex-wrap gap-2">
          {children}
          {clean === null && missed.length === 0 && <button type="button" disabled={busy} onClick={() => void send(() => markReviewClean(reviewId, true))} className={secondaryButtonClass} data-testid="review-clean">{t('review.missed.nothing')}</button>}
          <button type="button" onClick={() => { setError(null); setDraft({ category: '', atMs: position?.() ?? null, note: '' }); }} className={secondaryButtonClass} data-testid="review-missed-open">{t('review.missed.open')}</button>
        </div>
      ) : (
        <form
          className="space-y-4 rounded-lg border border-border p-4"
          data-testid="review-missed-form"
          data-help-exempt="a form opened inside the card, which has its own help"
          onSubmit={(e) => {
            e.preventDefault();
            const { category } = draft;
            if (!category) return;
            void send(() => saveMissed(reviewId, { category, atMs: draft.atMs, ...(draft.note.trim() ? { note: draft.note.trim() } : {}) }, draft.id));
          }}
        >
          <h3 className="font-semibold text-fg">{t(draft.id ? 'review.missed.editTitle' : 'review.missed.open')}</h3>
          <div>
            <label htmlFor={`${id}-category`} className="mb-1 block text-sm text-fg">{t('review.missed.category')}</label>
            <Select id={`${id}-category`} value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value as ReviewMissedCategory | '' })} className={`${fieldClass} w-full`} data-testid="review-missed-category">
              <option value="">{t('review.missed.choose')}</option>
              {REVIEW_MISSED_CATEGORIES.map((c) => <option key={c} value={c}>{findingCategoryLabel(t, c)}</option>)}
            </Select>
          </div>
          {position && (
            <div role="group" aria-label={t('review.missed.time')} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className="text-fg" data-testid="review-missed-time">{draft.atMs === null ? t('review.missed.noTime') : t('review.missed.at', { time: clock(draft.atMs, locale) })}</span>
              <button type="button" onClick={() => setDraft({ ...draft, atMs: position() })} className={`${linkClass} min-h-11 sm:min-h-0`} data-testid="review-missed-take-time">{t('review.missed.takeTime')}</button>
              {draft.atMs !== null && <button type="button" onClick={() => setDraft({ ...draft, atMs: null })} className={`${linkClass} min-h-11 sm:min-h-0`}>{t('review.missed.clearTime')}</button>}
            </div>
          )}
          <div>
            <label htmlFor={`${id}-note`} className="mb-1 block text-sm text-fg">{t('review.missed.note')}</label>
            <textarea id={`${id}-note`} dir="auto" rows={2} maxLength={500} value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} className={`${fieldClass} w-full`} data-testid="review-missed-note" />
          </div>
          <p className="text-sm text-fg-muted" data-testid="review-missed-child-safety">
            {childSafetyHref ? fillNodes(t('review.missed.childSafety'), { link: <Link href={childSafetyHref} className={linkClass}>{t('review.missed.childSafetyLink')}</Link> }) : t('review.missed.childSafetyTell')}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !draft.category} className={primaryButtonClass} data-testid="review-missed-save">{t('review.missed.save')}</button>
            <button type="button" disabled={busy} onClick={() => setDraft(null)} className={secondaryButtonClass}>{t('review.missed.cancel')}</button>
          </div>
        </form>
      )}
      {missed.length > 0 && (
        <>
          <h3 className="font-semibold text-fg">{t('review.missed.title')}</h3>
          <ul className="space-y-2">
            {missed.map((m) => {
              const name = m.answered_by_me ? null : reviewName(m, 'answered_by_name', locale);
              return (
                <li key={m.id} className="space-y-1 rounded-lg border border-border bg-surface-2 p-4" data-testid="review-missed-item">
                  <p className="font-medium text-fg">{findingCategoryLabel(t, m.category)}</p>
                  {m.note && <p dir="auto" className="whitespace-pre-wrap break-words text-fg">{m.note}</p>}
                  <p className="text-sm text-fg-muted">
                    {m.answered_by_me ? fillNodes(t('review.missed.byMe'), { time: <LocalTime value={m.answered_at} withTime /> }) : name ? fillNodes(t('review.answer.by'), { name: <bdi>{name}</bdi>, time: <LocalTime value={m.answered_at} withTime /> }) : t('review.answer.bySomeone')}
                  </p>
                  <p className="flex flex-wrap items-center gap-x-4 text-sm">
                    {m.at_ms !== null && (onPlay ? <button type="button" onClick={() => onPlay(Math.max(0, (m.at_ms ?? 0) - LEAD_MS))} className={`${linkClass} min-h-11 sm:min-h-0`}>{t('review.flags.playNamed', { time: clock(m.at_ms, locale) })}</button> : <span className="text-fg">{clock(m.at_ms, locale)}</span>)}
                    <button type="button" disabled={busy} onClick={() => setDraft({ id: m.id, category: m.category, atMs: m.at_ms, note: m.note ?? '' })} className={`${linkClass} min-h-11 sm:min-h-0`} data-testid="review-missed-edit">{t('review.missed.edit')}</button>
                    <button type="button" disabled={busy} onClick={() => void send(() => removeMissed(reviewId, m.id))} className={`${linkClass} min-h-11 sm:min-h-0`} data-testid="review-missed-remove">{t('review.missed.remove')}</button>
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
