'use client';

/**
 * A post under review: every picture of it and its text, in the version the reviewer decides on. A picture stays blurred
 * until it is shown while the review is about nudity or something sensitive was found in it, and every reveal is audited.
 */
import { formatNumber } from '@al-ummah/shared-types';
import type { ReviewDetailView, ReviewFindingView } from '@/lib/api/review';
import { flagPicture } from '@/lib/review-flags';
import { findingCategoryLabel } from '@/lib/review-labels';
import { useLanguage } from '@/i18n/I18nProvider';
import { cardClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { BLURRED, flagAnchor } from './FlagCard';

interface Props {
  reviewId: string;
  title: string;
  subject: ReviewDetailView['subject'];
  /** Every picture stays blurred, whatever was found in it */
  sensitive: boolean;
  findings: readonly ReviewFindingView[];
  pictureHosts: readonly string[];
  pictureFiles?: Readonly<Record<string, string>>;
  revealed: ReadonlySet<string>;
  onReveal: (url: string, number: number) => void;
}

export function PostSubject({ reviewId, title, subject, sensitive, findings, pictureHosts, pictureFiles, revealed, onReveal }: Props) {
  const { t, locale } = useLanguage();
  const pictures = subject?.pictures ?? [];
  return (
    <HelpCard help="moderation.review-post" id="review-player" className={`${cardClass} scroll-mt-24 space-y-4`} data-testid="review-post">
      <div>
        <h1 className="own-dir text-xl font-bold text-fg" dir="auto">{title}</h1>
        {subject?.edit && (
          <p className="mt-1 text-sm text-fg-muted" data-testid="review-post-edit">
            <Tip help="moderation.review-post-edit" className="me-2 rounded border border-border px-1.5 py-0.5 text-xs font-medium text-fg">{t('review.post.edit')}</Tip>
            {t('review.post.editHint')}
          </p>
        )}
      </div>
      {!subject && <p className="text-fg-muted" data-testid="review-post-gone">{t('review.post.gone')}</p>}
      {pictures.length > 0 && (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3" data-testid="review-post-pictures">
          {pictures.map((url, i) => {
            const src = flagPicture(reviewId, url, pictureHosts, pictureFiles);
            const name = t('review.post.picture', { number: formatNumber(locale, i + 1) });
            const found = findings.filter((f) => f.media_key === url);
            const blurred = (sensitive || found.some((f) => BLURRED.has(f.category))) && !revealed.has(url);
            return (
              <li key={url} className="space-y-1">
                <div className="relative overflow-hidden rounded border border-border bg-bg">
                  {/* eslint-disable-next-line @next/next/no-img-element -- a creator's upload, not optimizable */}
                  {src ? <img src={src} loading="lazy" referrerPolicy="no-referrer" alt={blurred ? t('review.blurred') : name} className={`aspect-square w-full object-contain ${blurred ? 'blur-xl' : ''}`} data-testid="review-post-picture" data-blurred={blurred} />
                    : <p className="flex aspect-square items-center justify-center p-3 text-center text-sm text-fg-muted">{t('review.post.elsewhere')}</p>}
                  {src && blurred && (
                    <button type="button" onClick={() => onReveal(url, i + 1)} className={`${secondaryButtonClass} absolute inset-0 m-auto h-fit w-fit`} aria-label={t('review.post.show', { name })} data-testid="review-post-reveal">
                      {t('review.reveal')}
                    </button>
                  )}
                </div>
                <p className="flex flex-wrap items-center justify-between gap-x-3 text-sm text-fg-muted">
                  <span className="py-1">{name}</span>
                  {src && !blurred && <a href={src} target="_blank" rel="noreferrer" className={`${linkClass} inline-block py-1`} aria-label={t('review.post.openNamed', { name })}>{t('review.post.open')}</a>}
                </p>
                {found.map((f) => <a key={f.id} href={`#${flagAnchor(f.id)}`} className={`${linkClass} block py-1 text-sm`}>{findingCategoryLabel(t, f.category)}</a>)}
              </li>
            );
          })}
        </ul>
      )}
      {subject?.description && (
        <div data-testid="review-post-text">
          <h2 className="mb-1 font-semibold text-fg">{t('review.post.text')}</h2>
          <p dir="auto" className="own-dir whitespace-pre-wrap break-words text-start text-fg [unicode-bidi:plaintext]">{subject.description}</p>
        </div>
      )}
    </HelpCard>
  );
}
