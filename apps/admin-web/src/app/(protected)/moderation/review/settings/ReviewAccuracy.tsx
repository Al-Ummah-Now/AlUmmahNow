'use client';

/**
 * How often the check of videos is right by people's answers, with the limits they suggest, and what is missing before
 * it should hold videos. A limit counts from the press on, with Undo; nothing here changes by itself.
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { formatFixed, type ReviewAccuracyCategory, type ReviewAccuracyView } from '@al-ummah/shared-types';
import { HelpCard } from '@/components/help/HelpCard';
import { useUndoableAction } from '@/components/undo/UndoToast';
import { cardClass, linkClass, secondaryButtonClass } from '@/components/ui';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatShortDate } from '@/i18n/translate';
import { setReviewLimit } from '@/lib/api/review';
import { AdminClientError } from '@/lib/list/api-client';
import { logger } from '@/lib/logger-client';
import { findingCategoryLabel } from '@/lib/review-labels';
import { needValue } from '@/lib/review-readiness';

type Failed = 'changed' | 'not_suggested' | 'failed';

function CategoryRow({ c, min }: { c: ReviewAccuracyCategory; min: ReviewAccuracyView['min'] }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { run } = useUndoableAction();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Failed | null>(null);
  const name = findingCategoryLabel(t, c.category);
  const total = c.right + c.wrong;
  const score = (n: number) => formatFixed(locale, n, 2);

  const put = async (limit: number | null, from: number | null) => {
    const r = await setReviewLimit(c.category, limit, from);
    if (!r.ok) throw new AdminClientError(r.error, r.status, r.code);
    router.refresh();
    return r.data;
  };
  const set = async (limit: number | null) => {
    setBusy(true);
    setFailed(null);
    try {
      await run({
        action: () => put(limit, c.limit),
        undo: (done) => put(done.previous, done.limit),
        message: limit === null ? t('review.accuracy.tookBack', { category: name }) : t('review.accuracy.accepted', { category: name, limit: score(limit) }),
        undoneMessage: t('review.accuracy.undone', { category: name }),
      });
    } catch (error) {
      const code = error instanceof AdminClientError ? error.code : undefined;
      logger.warn('[review] Limit not saved', { category: c.category, code });
      setFailed(code === 'changed' || code === 'not_suggested' ? code : 'failed');
      // What it is now
      if (code) router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const button = `${secondaryButtonClass} px-3 py-1.5 text-sm max-md:min-h-11`;
  return (
    <li className="space-y-2 py-4 text-sm" data-testid="review-accuracy-row" data-category={c.category} data-limit={c.limit ?? ''}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 className="text-base font-medium text-fg">{name}</h3>
        <p className="text-base text-fg" data-testid="review-accuracy-right">{total ? t('ai.feedback.right', { right: c.right, total }) : t('ai.feedback.noAnswers')}</p>
      </div>
      {(c.bulk > 0 || c.missed > 0) && (
        <p className="flex flex-wrap gap-x-6 gap-y-1 text-fg-muted">
          {c.missed > 0 && <span data-testid="review-accuracy-missed">{t('ai.feedback.missed', { count: c.missed })}</span>}
          {c.bulk > 0 && <span data-testid="review-accuracy-bulk">{t('review.accuracy.bulk', { count: c.bulk })}</span>}
        </p>
      )}
      {c.weeks.length > 0 && (
        <details data-testid="review-accuracy-weeks">
          <summary className={`${linkClass} w-fit cursor-pointer max-md:py-2`}>{t('review.accuracy.byWeek')}</summary>
          <ul className="mt-1 space-y-1 text-fg-muted">
            {c.weeks.map((w) => <li key={w.week}>{t('review.accuracy.week', { week: formatShortDate(`${w.week}T00:00:00Z`, locale, 'UTC'), right: w.right, total: w.right + w.wrong })}</li>)}
          </ul>
        </details>
      )}
      {c.suggestion ? (
        <div className="space-y-2 border-s-4 border-accent ps-3" data-testid="review-suggestion">
          <p className="font-medium text-fg">{t('ai.feedback.suggested', { suggested: score(c.suggestion.suggested), current: score(c.suggestion.current) })}</p>
          <p className="text-fg-muted">{t('ai.feedback.effect', { avoided: c.suggestion.avoided, of: c.suggestion.of })} {t('review.accuracy.tested')}</p>
          <button type="button" disabled={busy} className={button} aria-label={t('review.accuracy.acceptLabel', { category: name })} onClick={() => void set(c.suggestion!.suggested)} data-testid="review-limit-accept">{t('review.accuracy.accept')}</button>
        </div>
      ) : (
        <p className="text-fg-muted" data-testid="review-accuracy-advice">
          {c.advice === 'few' ? t('review.accuracy.few', { answers: min.answers, videos: min.videos })
            : c.advice === 'never_right' || c.advice === 'not_tested' ? t(`review.accuracy.${c.advice}`)
            : c.advice === 'child_safety' || c.advice === 'nothing_to_gain' ? t(`ai.feedback.${c.advice}`) : null}
        </p>
      )}
      {c.limit !== null && (
        <p className="flex flex-wrap items-center gap-3 text-fg" data-testid="review-limit-now">
          {t('review.accuracy.limitNow', { limit: score(c.limit) })}
          <button type="button" disabled={busy} className={button} aria-label={t('review.accuracy.takeBackLabel', { category: name })} onClick={() => void set(null)} data-testid="review-limit-take-back">{t('review.accuracy.takeBack')}</button>
        </p>
      )}
      {failed && <p role="alert" className="text-danger-fg" data-testid="review-limit-failed">{t(`review.accuracy.${failed}`)}</p>}
    </li>
  );
}

export function ReviewAccuracy({ view }: { view: ReviewAccuracyView }) {
  const { t, locale } = useLanguage();
  const { readiness } = view;
  return (
    <>
      <HelpCard help="moderation.review-ready" className={`relative ${cardClass} max-w-2xl space-y-3`} data-testid="review-ready" data-ready={readiness.ready}>
        <h2 className="font-semibold text-fg">{t('review.ready.title')}</h2>
        <p className="text-fg">{t(readiness.ready ? 'review.ready.yes' : 'review.ready.no')}</p>
        <ul className="divide-y divide-border border-y border-border text-sm">
          {readiness.needs.map((n) => (
            <li key={n.key} className="flex items-baseline gap-3 py-2" data-testid="review-need" data-key={n.key} data-ok={n.ok}>
              <span className={`w-16 shrink-0 font-medium ${n.ok ? 'text-fg-muted' : 'text-fg'}`}>{t(n.ok ? 'review.ready.met' : 'review.ready.notMet')}</span>
              <span className="min-w-0 text-fg">{t(`review.ready.need.${n.key}`)}<span className="block text-fg-muted">{needValue(t, locale, n)}</span></span>
            </li>
          ))}
        </ul>
        <p className="text-sm text-fg-muted">{t('review.ready.note')}</p>
      </HelpCard>
      <HelpCard help="moderation.review-accuracy" className={`relative ${cardClass} max-w-2xl`} data-testid="review-accuracy">
        <h2 className="mb-1 font-semibold text-fg">{t('review.accuracy.title')}</h2>
        <p className="mb-4 text-sm text-fg-muted">{t('review.accuracy.intro')}</p>
        {view.categories.length === 0 ? (
          <p className="text-fg" data-testid="review-accuracy-empty">{t('review.accuracy.empty')}</p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">{view.categories.map((c) => <CategoryRow key={c.category} c={c} min={view.min} />)}</ul>
        )}
      </HelpCard>
    </>
  );
}
