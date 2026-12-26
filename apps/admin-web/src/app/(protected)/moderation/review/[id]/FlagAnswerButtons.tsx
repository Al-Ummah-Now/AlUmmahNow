'use client';

/** "Is this right?": Right, Wrong, what was answered and by whom, and why. An answer can be changed or taken back at any time. */
import { useId, useState } from 'react';
import type { ReviewFlagAnswer } from '@al-ummah/shared-types';
import type { ReviewFindingView } from '@/lib/api/review';
import { reviewName } from '@/lib/review-names';
import { useLanguage } from '@/i18n/I18nProvider';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import { fieldClass, linkClass } from '@/components/ui';

export interface AnswerProps {
  answer: ReviewFindingView['answer'];
  /** What was answered about an earlier check of the same moment */
  earlier: ReviewFindingView['earlier_answer'];
  /** Being saved */
  busy: boolean;
  /** The last answer was not saved */
  failed: boolean;
  onAnswer: (answer: ReviewFlagAnswer | null, reason?: string) => void;
  /** In a table's cell: without the line above it, and without who answered (the row says that) */
  compact?: boolean;
  /** Where a note is written elsewhere, or not at all */
  noReason?: boolean;
  /** What it is about, for the buttons' names where there are many of them */
  about?: string;
  testIds?: { right: string; wrong: string };
}

const buttonClass = (on: boolean, compact = false) =>
  `inline-flex ${compact ? 'max-md:min-h-11 max-md:grow px-3 text-sm' : 'min-h-11 min-w-24 px-4'} items-center justify-center gap-2 rounded border py-2 font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-focus aun-disabled-secondary ${on ? 'border-accent bg-accent text-on-accent' : 'border-border bg-surface text-fg hover:bg-surface-hover'}`;

export function FlagAnswerButtons({ answer, earlier, busy, failed, onAnswer, compact = false, noReason = compact, about, testIds }: AnswerProps) {
  const { t, locale } = useLanguage();
  const id = useId();
  const [writing, setWriting] = useState(false);
  const [reason, setReason] = useState('');
  const given = answer?.answer ?? null;
  const name = answer && !answer.answered_by_me ? reviewName(answer, 'answered_by_name', locale) : null;

  return (
    <div className={compact ? 'space-y-1' : 'space-y-2 border-t border-border pt-3'}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2" role="group" aria-labelledby={`${id}-q`} aria-busy={busy || undefined}>
        <span id={`${id}-q`} className="text-sm font-medium text-fg">{t('review.answer.question')}</span>
        <span className={`flex gap-2 ${compact ? 'max-md:w-full flex-wrap' : ''}`}>
          {(['right', 'wrong'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={given === value} disabled={busy} onClick={() => { setWriting(false); onAnswer(given === value ? null : value); }} className={buttonClass(given === value, compact)} aria-label={about ? t('ai.row.about', { action: t(`review.answer.${value}`), text: about }) : undefined} data-testid={testIds?.[value] ?? `review-flag-${value}`}>
              <svg data-help-exempt="inside the labelled Right or Wrong button" aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d={value === 'right' ? 'M3 8.5l3.2 3.2L13 4.8' : 'M4 4l8 8M12 4l-8 8'} /></svg>
              {t(`review.answer.${value}`)}
            </button>
          ))}
        </span>
        {!compact && (
          <span role="status" className="text-sm text-fg-muted" data-testid="review-flag-saved">
            {busy ? t('review.answer.saving')
              : answer?.answered_by_me ? t('review.answer.saved')
              : answer && (name ? fillNodes(t('review.answer.by'), { name: <bdi>{name}</bdi>, time: <LocalTime value={answer.answered_at} withTime /> }) : t('review.answer.bySomeone'))}
          </span>
        )}
      </div>
      {earlier && !answer && (
        <p className="text-sm text-fg-muted" data-testid="review-flag-earlier">
          {fillNodes(t(earlier.answer === 'right' ? 'review.answer.earlierRight' : 'review.answer.earlierWrong'), { time: <LocalTime value={earlier.answered_at} /> })}
        </p>
      )}
      {failed && !busy && <p role="alert" className="text-sm text-danger-fg" data-testid="review-flag-failed">{t('review.answer.failed')}</p>}
      {answer?.reason && !writing && <p className="break-words text-sm text-fg" data-testid="review-flag-why"><span className="text-fg-muted">{t('review.answer.why')}</span> <bdi dir="auto">{answer.reason}</bdi></p>}
      {given && !noReason && answer?.answered_by_me && !writing && (
        <button type="button" disabled={busy} onClick={() => { setReason(answer.reason ?? ''); setWriting(true); }} className={`${linkClass} min-h-11 text-sm sm:min-h-0`} data-testid="review-flag-add-why">{t(answer.reason ? 'review.answer.changeWhy' : 'review.answer.addWhy')}</button>
      )}
      {given && writing && (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setWriting(false); onAnswer(given, reason.trim()); }}>
          <label htmlFor={`${id}-why`} className="min-w-48 flex-1 text-sm text-fg">
            {t('review.answer.whyLabel')}
            <input id={`${id}-why`} dir="auto" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className={`${fieldClass} mt-1 min-h-11 w-full`} data-testid="review-flag-why-input" />
          </label>
          <button type="submit" className={buttonClass(true)} data-testid="review-flag-why-save">{t('review.answer.saveWhy')}</button>
          <button type="button" onClick={() => setWriting(false)} className={buttonClass(false)}>{t('review.answer.cancel')}</button>
        </form>
      )}
    </div>
  );
}
