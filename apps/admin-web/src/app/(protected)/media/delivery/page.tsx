import Link from '@/components/AppLink';
import { getMediaSummary } from '@/lib/api/admin';
import { getCostRates, getMonthlyBudget } from '@/lib/api/costs';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import type { MessageKey } from '@/i18n/translate';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { CostSection, SpeedSection } from '../sections';
import { PERIODS, parsePeriod, pricesOf } from '../metrics';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const PERIOD_LABEL: Record<number, MessageKey> = { 7: 'mediaDelivery.period7', 30: 'mediaDelivery.period30', 90: 'mediaDelivery.period90' };

/**
 * Media pipeline › Delivery: Bunny against R2 + Cloudflare CDN, the figures that pick a source: time to playable and
 * cost with the projection against the monthly budget, over the period the buttons pick. Playback quality per source
 * is on Analytics › Playback quality.
 */
export default async function MediaDeliveryPage({ searchParams }: PageProps) {
  if (!(await requireTab('/media', 'delivery'))) return null;
  const params = await searchParams;

  const days = parsePeriod(params.days);
  const { t, locale } = await getI18n();
  const [summaryResult, budgetResult, ratesResult] = await Promise.allSettled([getMediaSummary(days), getMonthlyBudget(), getCostRates()]);
  const fail = (what: string, reason: unknown) => logger.error(`[delivery] Failed to load ${what}`, { error: reason instanceof Error ? reason.message : String(reason) });
  if (summaryResult.status === 'rejected') fail('summary', summaryResult.reason);
  if (budgetResult.status === 'rejected') fail('budget', budgetResult.reason);
  if (ratesResult.status === 'rejected') fail('rates', ratesResult.reason);
  const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;
  // The one admin-set budget (Costs → Alerts); null while unset or unavailable
  const budgetUsd = budgetResult.status === 'fulfilled' ? budgetResult.value : null;
  // The admin-managed rates (Costs → Settings → Rates): a rate change there moves this projection too
  const rates = ratesResult.status === 'fulfilled' ? ratesResult.value : null;
  const prices = pricesOf(rates?.effective);

  return (
    <div>
      <div className="mb-4 max-w-3xl">
        <h2 className="text-xl font-semibold text-fg">{t('mediaDelivery.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('mediaDelivery.subtitle')}</p>
      </div>
      {/* The period filters everything on this tab, so its buttons sit right above it */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-fg" id="delivery-period-title">{t('mediaDelivery.periodTitle')}</h2>
        <nav aria-labelledby="delivery-period-title" data-testid="delivery-period">
          <ul className="flex flex-wrap gap-1">
            {PERIODS.map((p) => (
              <li key={p}>
                <Link
                  href={`?${new URLSearchParams({ days: String(p) })}`}
                  aria-current={p === days ? 'page' : undefined}
                  className={`block rounded px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                    p === days ? 'bg-accent text-on-accent font-medium' : 'border border-border text-fg hover:bg-surface-hover'
                  }`}
                >
                  {t(PERIOD_LABEL[p])}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>

      {summary ? (
        <>
          <SpeedSection summary={summary} t={t} locale={locale} />
          <CostSection summary={summary} t={t} locale={locale} budgetUsd={budgetUsd} prices={prices} pricesAsOf={rates?.effectiveDate ?? null} />
        </>
      ) : (
        <SectionLoadError testId="delivery-summary-error" message={t('mediaDelivery.summaryFailed')} retry={t('common.retry')} />
      )}
    </div>
  );
}
