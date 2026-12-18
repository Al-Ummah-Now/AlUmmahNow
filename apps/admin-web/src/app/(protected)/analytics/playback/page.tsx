import Link from '@/components/AppLink';
import { getMediaQoeLive, getMediaSummary } from '@/lib/api/admin';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import type { MessageKey } from '@/i18n/translate';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { LiveQoe } from '../../media/LiveQoe';
import { PlaybackSection } from '../../media/sections';
import { PERIODS, parsePeriod } from '../../media/metrics';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const PERIOD_LABEL: Record<number, MessageKey> = { 7: 'mediaDelivery.period7', 30: 'mediaDelivery.period30', 90: 'mediaDelivery.period90' };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Analytics › Playback quality: what viewers get from each source (Bunny, R2). Now and in the last hour (live, from the
 * players' beacons) and over the period the buttons pick (startup, rebuffering, bitrate, errors, fallbacks, per day).
 * The two reads are separate: one failing leaves the other in place. Media:manage, as the figures before.
 */
export default async function PlaybackQualityPage({ searchParams }: PageProps) {
  if (!(await requireTab('/analytics', 'playback'))) return null;
  const params = await searchParams;
  const days = parsePeriod(params.days);
  const { t, locale } = await getI18n();
  const [qoeResult, summaryResult] = await Promise.allSettled([getMediaQoeLive(), getMediaSummary(days)]);
  if (qoeResult.status === 'rejected') logger.error('[analytics] Failed to load playback now', { error: message(qoeResult.reason) });
  if (summaryResult.status === 'rejected') logger.error('[analytics] Failed to load playback over the period', { days, error: message(summaryResult.reason) });
  const qoe = qoeResult.status === 'fulfilled' && qoeResult.value.ok ? qoeResult.value.data : null;
  const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;

  return (
    <div>
      <LiveQoe initial={qoe} />

      {/* The period filters the figures below it, so its buttons sit right above them */}
      <div className="mt-6 mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-fg" id="playback-period-title">{t('mediaDelivery.periodTitle')}</h2>
        <nav aria-labelledby="playback-period-title" data-testid="playback-period">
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
        <PlaybackSection summary={summary} t={t} locale={locale} />
      ) : (
        <SectionLoadError testId="playback-summary-error" message={t('mediaDelivery.summaryFailed')} retry={t('common.retry')} />
      )}
    </div>
  );
}
