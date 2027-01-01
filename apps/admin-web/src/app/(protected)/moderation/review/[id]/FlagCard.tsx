'use client';

/**
 * One thing the check found, with what it is about: the picture that was checked, or the words, and its time; how sure
 * the check was; its own sentence; and the reviewer's answer. A sensitive picture stays blurred until it is shown.
 */
import { useCallback, useState } from 'react';
import { ANIMATED_PICTURE, formatClock, formatFixed, isCheckJudgement } from '@al-ummah/shared-types';
import type { ReviewDetailView, ReviewFindingView } from '@/lib/api/review';
import { flagPicture, flagTime, flagWords, madeBefore, sureness } from '@/lib/review-flags';
import { findingCategoryLabel, findingSourceLabel } from '@/lib/review-labels';
import { useLanguage } from '@/i18n/I18nProvider';
import { linkClass } from '@/components/ui';
import { Sep } from '@/components/Sep';
import { CheckSaid, EarlierText, Marked } from '@/components/moderation/Evidence';
import { writtenField } from '@/lib/moderation/evidence';
import { FlagAnswerButtons, type AnswerProps } from './FlagAnswerButtons';

/** Sensitive pictures: blurred until the reviewer asks for one, which is audited. */
export const BLURRED: ReadonlySet<string> = new Set(['sexual', 'gore', 'disturbing', 'sexual_explicit_language', 'S12', 'minor_present', ANIMATED_PICTURE]);

export const clock = (ms: number, locale: string): string => formatClock(locale, Math.floor(ms / 1000));

export const flagAnchor = (id: string): string => `flag-${id}`;

const PICTURE_SOURCES = new Set(['frame', 'thumbnail', 'image']);

interface Props {
  flag: ReviewFindingView;
  reviewId: string;
  /** What the hold rests on, in words; null for any other flag */
  held: string | null;
  /** Today's thumbnail: shown for a check that did not keep the one it looked at */
  poster: string | null;
  pictureHosts: readonly string[];
  pictureFiles?: Readonly<Record<string, string>>;
  shown: boolean;
  onReveal: () => void;
  /** Absent where nothing plays */
  onPlay?: ((ms: number) => void) | undefined;
  /** The title, description and tags as they are now */
  written?: ReviewDetailView['subject'];
  /** Absent while admin-api takes no answers */
  answer?: AnswerProps | undefined;
}

export function FlagCard({ flag, reviewId, held, poster, pictureHosts, pictureFiles, shown, onReveal, onPlay, written = null, answer }: Props) {
  const { t, locale } = useLanguage();
  const [gone, setGone] = useState(false);
  // A picture that failed before the page was ready tells nobody later
  const image = useCallback((el: HTMLImageElement | null) => {
    if (el?.complete && el.naturalWidth === 0) setGone(true);
  }, []);
  const category = findingCategoryLabel(t, flag.category);
  const time = flagTime(flag);
  const words = flag.quran_ref ? null : flagWords(flag);
  const field = flag.source === 'metadata' ? writtenField(flag.field) : null;
  const pictured = PICTURE_SOURCES.has(flag.source);
  const checked = pictured ? flagPicture(reviewId, flag.media_key, pictureHosts, pictureFiles) : null;
  const now = pictured && !checked && flag.source === 'thumbnail' ? poster : null;
  const picture = gone ? null : checked ?? now;
  const judged = isCheckJudgement(flag);
  const blurred = BLURRED.has(flag.category) && !shown;
  const range = time && (time.to !== null ? t('review.flags.range', { from: clock(time.from, locale), to: clock(time.to, locale) }) : clock(time.from, locale));

  return (
    <li id={flagAnchor(flag.id)} tabIndex={-1} className="scroll-mt-24 space-y-3 rounded-lg border border-border bg-surface-2 p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus target:border-accent" data-testid="review-flag" data-flag={flag.id} data-category={flag.category} data-source={flag.source}>
      {held && <p className="w-fit rounded bg-chip-pending-bg px-2 py-1 text-sm font-medium text-chip-pending-fg" data-help-exempt="a whole sentence, the card has its own help" data-testid="review-flag-held">{held}</p>}
      <div className={pictured ? 'grid gap-4 sm:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]' : ''}>
        {pictured && (
          <div className="space-y-1">
            {picture ? (
              <div className="relative overflow-hidden rounded border border-border bg-bg">
                {/* eslint-disable-next-line @next/next/no-img-element -- streamed, never cached, not optimizable */}
                <img ref={image} src={picture} referrerPolicy="no-referrer" onError={() => setGone(true)} alt={blurred ? t('review.blurred') : `${findingSourceLabel(t, flag.source)}: ${category}`} className={`aspect-video w-full object-contain ${blurred ? 'blur-xl' : ''}`} data-testid="review-flag-picture" />
                {blurred && (
                  <button type="button" onClick={onReveal} className="absolute inset-0 m-auto h-fit min-h-11 w-fit rounded border border-border bg-surface px-4 py-2 text-sm font-medium text-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" data-testid="review-reveal">
                    {t('review.reveal')}
                  </button>
                )}
              </div>
            ) : (
              <p className="flex aspect-video items-center justify-center rounded border border-border bg-bg p-3 text-center text-sm text-fg-muted" data-testid="review-flag-no-picture">{t('review.flags.noPicture')}</p>
            )}
            {picture && now && <p className="text-xs text-fg-muted" data-testid="review-flag-thumbnail-now">{t('review.flags.thumbnailNow')}</p>}
            {picture && checked && flag.source === 'thumbnail' && poster && checked !== poster && <p className="text-xs text-fg-muted" data-testid="review-flag-thumbnail-changed">{t('review.flags.thumbnailChecked')}</p>}
          </div>
        )}
        <div className="min-w-0 space-y-2">
          <h3 className="font-semibold text-fg">{category}</h3>
          <p className="text-sm text-fg-muted">
            <span data-testid="review-flag-source">{field ? t(`review.flags.field.${field}`) : findingSourceLabel(t, flag.source)}</span>
            {judged && <><Sep /><span data-testid="review-flag-sure">{t(`review.flags.sure.${sureness(flag.score)}`)} <span className="tabular-nums">({formatFixed(locale, flag.score, 2)})</span></span></>}
          </p>
          {!judged && <p className="text-fg" data-testid="review-flag-animated">{t('review.flags.animated')}</p>}
          {time && (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg" data-testid="review-flag-time" data-kind={time.kind}>
              <span>{time.kind === 'passage' ? t('review.flags.passage', { range: range ?? '' }) : time.kind === 'about' ? t('review.flags.about', { time: range ?? '' }) : range}</span>
              {onPlay && <button type="button" onClick={() => onPlay(time.play)} className={`${linkClass} inline-flex min-h-11 items-center gap-1 font-medium sm:min-h-0`} aria-label={t('review.flags.playNamed', { time: clock(time.play, locale) })} data-testid="review-flag-play"><PlayIcon />{t('review.flags.play')}</button>}
            </p>
          )}
          {flag.quran_ref && <p className="text-fg">{t('review.quranRef', { ref: flag.quran_ref })}</p>}
          {words && madeBefore(flag, written) && <EarlierText t={t} testId="review-flag-earlier-text" />}
          {words && (
            <blockquote dir="auto" className="whitespace-pre-wrap break-words rounded border-s-4 border-border bg-bg p-3 text-fg" data-testid="review-flag-words">
              {words.before}{words.quote && <Marked testId="review-flag-quote">{words.quote}</Marked>}{words.after}{words.cut && '…'}
            </blockquote>
          )}
          {words?.cut && <p className="text-xs text-fg-muted" data-testid="review-flag-cut">{t('review.flags.cut')}</p>}
          {flag.rationale && <CheckSaid sentence={flag.rationale} t={t} locale={locale} testId="review-flag-rationale" />}
        </div>
      </div>
      {answer && judged && <FlagAnswerButtons {...answer} />}
    </li>
  );
}

function PlayIcon() {
  return <svg data-help-exempt="inside the labelled Play button" aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="currentColor"><path d="M4 2.5v11l9-5.5z" /></svg>;
}
