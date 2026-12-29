'use client';

/** What was decided: on this review (the Decision card), and every decision on the same item (the list). */
import type { ReviewDetailView } from '@/lib/api/review';
import { decisionsOf, HISTORY_LIMIT, type ReviewDecisionRow } from '@/lib/review-flags';
import { reviewName } from '@/lib/review-names';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { fillNodes } from '@/components/audit/fill';
import { LocalTime } from '@/components/LocalTime';
import Link from '@/components/AppLink';
import { cardClass, linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';

/** Who decided what and when, then the reason and the note to the creator. */
function DecisionText({ row }: { row: ReviewDecisionRow }) {
  const { t, locale } = useLanguage();
  const name = reviewName(row.decidedBy, 'decided_by_name', locale);
  const time = <LocalTime value={row.at} withTime />;
  return (
    <div className="space-y-1 text-sm">
      <p className="text-fg" data-testid="review-decided-what">
        {row.outcome === 'passed' ? fillNodes(t('review.decisions.passed'), { time })
          : name ? fillNodes(t(`review.decisions.${row.outcome}`), { name: <bdi>{name}</bdi>, time })
          : fillNodes(t(`review.decisions.${row.outcome}NoName`), { time })}
      </p>
      {row.reason && <p className="text-fg" data-testid="review-decided-reason"><span className="text-fg-muted">{t('review.decisions.reason')}</span> {translateDynamic(t, 'review.reasonCodes', row.reason)}</p>}
      {row.note && <p className="break-words text-fg" data-testid="review-decided-note"><span className="text-fg-muted">{t('review.decisions.note')}</span> <bdi dir="auto" className="whitespace-pre-wrap">{row.note}</bdi></p>}
    </div>
  );
}

/** What the card names; every other kind of picture is "this item" */
const NAMED = ['video', 'audio_track', 'livestream', 'post'] as const;

/** This review's own outcome; nothing while it is undecided. */
export function DecidedSummary({ review }: Pick<ReviewDetailView, 'review'>) {
  const [row] = decisionsOf({ review, history: [review] });
  return row ? <div className="rounded border border-border bg-surface-2 p-3" data-help-exempt="whole sentences inside the card, which has its own help" data-testid="review-decided" data-outcome={row.outcome}><DecisionText row={row} /></div> : null;
}

/** An "Only recorded" check: what happened (nothing), and what the check would have done. */
export function RecordedOnly({ review }: Pick<ReviewDetailView, 'review'>) {
  const { t } = useLanguage();
  const cause = review.hold_cause ? translateDynamic(t, 'review.holdCause', review.hold_cause) : null;
  return (
    <div className="space-y-2 text-sm text-fg" data-testid="review-recorded-only" data-route={review.route ?? undefined}>
      <p className="font-medium">{t('review.recorded.nothingHeld')}</p>
      {review.checked_at && <p>{review.route === 'hold' ? (cause ? t('review.recorded.wouldHoldFor', { cause }) : t('review.recorded.wouldHold')) : t('review.recorded.wouldPass')}</p>}
      <p className="text-fg-muted">{t('review.recorded.noDecision')}</p>
    </div>
  );
}

export function DecisionsList({ detail }: { detail: ReviewDetailView }) {
  const { t } = useLanguage();
  const rows = decisionsOf(detail);
  return (
    <HelpCard help="moderation.review-decisions" className={cardClass} data-testid="review-decisions">
      <h2 className="mb-3 font-semibold text-fg">{t(`review.decisions.title.${NAMED.find((type) => type === detail.review.subject_type) ?? 'image'}`)}</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="review-decisions-empty">{t('review.decisions.empty')}</p>
      ) : (
        <ol className="divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="space-y-2 py-3 first:pt-0 last:pb-0" data-testid="review-decision-row" data-review={row.id} data-outcome={row.outcome}>
              <DecisionText row={row} />
              <p className="flex flex-wrap items-center gap-2 text-sm">
                {row.appeal && <Tip help="moderation.review-appeal" className="rounded bg-chip-dismissed-bg px-1.5 py-0.5 text-xs font-medium text-chip-dismissed-fg">{t('review.appeal')}</Tip>}
                {row.current ? <span className="text-fg-muted" data-testid="review-decision-current">{t('review.decisions.current')}</span> : <Link href={`/moderation/review/${encodeURIComponent(row.id)}`} className={`${linkClass} inline-flex min-h-11 items-center sm:min-h-0`} data-testid="review-decision-open">{t('review.decisions.open')}</Link>}
              </p>
            </li>
          ))}
        </ol>
      )}
      {detail.history.length >= HISTORY_LIMIT && <p className="mt-3 text-xs text-fg-muted">{t('review.decisions.limit', { count: HISTORY_LIMIT })}</p>}
    </HelpCard>
  );
}
