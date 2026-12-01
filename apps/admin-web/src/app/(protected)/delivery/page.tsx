import { redirect } from 'next/navigation';
import Link from '@/components/AppLink';
import { getMediaSummary } from '@/lib/api/admin';
import { getMonthlyBudget } from '@/lib/api/costs';
import { getAdminSession } from '@/lib/auth';
import { canManageMedia } from '@/lib/roles';
import { getI18n } from '@/i18n/server';
import type { MessageKey } from '@/i18n/translate';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { CostSection, PlaybackSection, SpeedSection } from './sections';
import { PERIODS, parsePeriod } from './metrics';
import { legacyDeliveryTarget } from './legacy';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const PERIOD_LABEL: Record<number, MessageKey> = { 7: 'mediaDelivery.period7', 30: 'mediaDelivery.period30', 90: 'mediaDelivery.period90' };

/**
 * Delivery › Overview: time to playable, playback quality per source and cost with the projection against the
 * monthly budget, over the period the buttons pick. The other tabs are their own routes (layout.tsx).
 */
export default async function DeliveryOverviewPage({ searchParams }: PageProps) {
  const params = await searchParams;
  // Old one-page links (?video=, ?status=) open the tab that now holds what they pointed at
  const legacy = legacyDeliveryTarget(params);
  const session = await getAdminSession();
  if (!canManageMedia(session?.user.role)) redirect('/delivery/live');
  if (legacy) redirect(legacy);

  const days = parsePeriod(params.days);
  const { t, locale } = await getI18n();
  const [summaryResult, budgetResult] = await Promise.allSettled([getMediaSummary(days), getMonthlyBudget()]);
  const fail = (what: string, reason: unknown) => logger.error(`[delivery] Failed to load ${what}`, { error: reason instanceof Error ? reason.message : String(reason) });
  if (summaryResult.status === 'rejected') fail('summary', summaryResult.reason);
  if (budgetResult.status === 'rejected') fail('budget', budgetResult.reason);
  const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;
  // The one admin-set budget (Costs → Alerts); null while unset or unavailable
  const budgetUsd = budgetResult.status === 'fulfilled' ? budgetResult.value : null;

  return (
    <div>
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
          <PlaybackSection summary={summary} t={t} locale={locale} />
          <CostSection summary={summary} t={t} locale={locale} budgetUsd={budgetUsd} />
        </>
      ) : (
        <SectionLoadError testId="delivery-summary-error" message={t('mediaDelivery.summaryFailed')} retry={t('common.retry')} />
      )}
    </div>
  );
}
