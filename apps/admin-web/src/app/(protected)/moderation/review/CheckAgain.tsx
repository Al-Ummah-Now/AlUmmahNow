'use client';

/**
 * "Run checks again" (docs/specs/VIDEO-REVIEW.md §7): checks that stopped half way or gave no result. It counts first,
 * asks with the count, then says what came of each. With `review` it is about that one review (its own page).
 */
import { useState } from 'react';
import Link from '@/components/AppLink';
import { ConfirmDialog, useContentAction } from '@/components/content/actions';
import { HelpCard } from '@/components/help/HelpCard';
import { cardClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { translateDynamic } from '@/i18n/translate';
import { getChecksToRunAgain, runChecksAgain, type ReviewRowView } from '@/lib/api/review';
import { reviewName } from '@/lib/review-names';

interface Preview {
  ids: string[];
  names: Map<string, string>;
  stopped: number;
  failed: number;
  more: boolean;
  runMax: number;
}
interface Outcome {
  queued: number;
  refused: Array<{ id: string; name: string; why: string }>;
}

export function CheckAgain({ review }: { review?: { id: string } }) {
  const { t, locale } = useLanguage();
  const { run, busy, error, setError } = useContentAction();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [nothing, setNothing] = useState(false);

  const ask = async () => {
    setError(null);
    setOutcome(null);
    setNothing(false);
    if (review) return setPreview({ ids: [review.id], names: new Map(), stopped: 0, failed: 1, more: false, runMax: 1 });
    const found = await run('count', getChecksToRunAgain, { refresh: false });
    if (!found) return;
    const rows: ReviewRowView[] = [...found.stopped.items, ...found.failed.items];
    if (!rows.length) return setNothing(true);
    setPreview({
      ids: rows.map((r) => r.id),
      names: new Map(rows.map((r) => [r.id, reviewName(r, 'title', locale) ?? r.subject_id])),
      stopped: found.stopped.items.length,
      failed: found.failed.items.length,
      more: found.stopped.more || found.failed.more,
      runMax: found.runMax,
    });
  };

  const start = async (p: Preview) => {
    setPreview(null);
    const sum: Outcome = { queued: 0, refused: [] };
    for (let i = 0; i < p.ids.length; i += p.runMax) {
      setProgress({ done: i, total: p.ids.length });
      const part = await run('run', () => runChecksAgain(p.ids.slice(i, i + p.runMax)));
      // The error is shown; what was started before it still counts
      if (!part) break;
      sum.queued += part.queued;
      for (const r of part.results) if (!r.queued) sum.refused.push({ id: r.id, name: p.names.get(r.id) ?? '', why: r.why });
    }
    setProgress(null);
    if (sum.queued || sum.refused.length) setOutcome(sum);
  };

  const working = busy !== null || progress !== null;
  const label = progress ? (review ? t('review.checkAgain.starting') : t('review.checkAgain.progress', progress)) : busy ? t('review.checkAgain.counting') : t(review ? 'review.checkAgain.one' : 'review.checkAgain.button');
  return (
    <div className="space-y-3" data-testid="review-check-again">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className={secondaryButtonClass} disabled={working} onClick={() => void ask()} data-testid="review-check-again-button">{label}</button>
        <span role="status" className="text-sm text-fg" data-testid="review-check-again-status">
          {nothing && t('review.checkAgain.none')}
          {outcome && outcome.queued > 0 && t('review.checkAgain.started', { count: outcome.queued })}
          {outcome && review && outcome.refused[0] && translateDynamic(t, 'review.checkAgain.why', outcome.refused[0].why)}
        </span>
      </div>
      {error && <p role="alert" className="text-sm text-danger-fg" data-testid="review-check-again-error">{error}</p>}
      {outcome && !review && outcome.refused.length > 0 && (
        <HelpCard help="moderation.review-not-started" className={`${cardClass} space-y-2`} data-testid="review-check-again-refused">
          <h2 className="font-semibold text-fg">{t('review.checkAgain.notStarted', { count: outcome.refused.length })}</h2>
          <ul className="space-y-2 text-sm">
            {outcome.refused.map((r) => (
              <li key={r.id}>
                <Link href={`/moderation/review/${encodeURIComponent(r.id)}`} className={linkClass}><bdi>{r.name}</bdi></Link>
                <span className="block text-fg-muted">{translateDynamic(t, 'review.checkAgain.why', r.why)}</span>
              </li>
            ))}
          </ul>
        </HelpCard>
      )}
      {preview && (
        <ConfirmDialog
          open
          testId="review-check-again"
          title={t(review ? 'review.checkAgain.oneTitle' : 'review.checkAgain.title')}
          body={t('review.checkAgain.body')}
          bullets={[
            ...(preview.stopped ? [t('review.checkAgain.stopped', { count: preview.stopped })] : []),
            ...(preview.failed && !review ? [t('review.checkAgain.failed', { count: preview.failed })] : []),
            ...(preview.more ? [t('review.checkAgain.more')] : []),
            t('review.checkAgain.budget'),
          ]}
          confirmLabel={review ? t('review.checkAgain.one') : t('review.checkAgain.confirm', { count: preview.ids.length })}
          filledConfirm
          onCancel={() => setPreview(null)}
          onConfirm={() => void start(preview)}
        />
      )}
    </div>
  );
}
