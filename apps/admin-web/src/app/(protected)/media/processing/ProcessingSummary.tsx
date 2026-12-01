'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from '@/components/AppLink';
import type { MediaLive } from '@/lib/api/types';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatStat } from '@/i18n/translate';
import { linkClass } from '@/components/ui';
import { useMediaLive, LIVE_REFRESH_MS } from '../LiveTranscodes';
import { deliveryFormats } from '../format';

/**
 * The top of Media pipeline › Processing: transcoding now, queued, the oldest wait (the transcoder's live figures,
 * kept fresh like Overview's card) and the failures of the last day. While a listed video is transcoding or queued
 * the list is read again every 30 s with the page visible (and on every transcode event), so its rows move on their own.
 */
export function ProcessingSummary({ initial, failedLast24h, active }: { initial: MediaLive | null; /** null when unreadable */ failedLast24h: number | null; /** A listed video is transcoding or queued */ active: boolean }) {
  const { t, locale } = useLanguage();
  const router = useRouter();
  const { live, stale } = useMediaLive(initial);
  const f = deliveryFormats(locale);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, router]);

  const tiles: { key: string; label: string; value: string; href?: string }[] = [
    { key: 'transcoding', label: t('processing.summaryTranscoding'), value: live ? formatStat(live.transcoding, locale) : '—', href: '/media/processing?status=transcoding' },
    { key: 'queued', label: t('processing.summaryQueued'), value: live ? formatStat(live.queued, locale) : '—', href: '/media/processing?status=queued' },
    {
      key: 'oldest',
      label: t('processing.summaryOldest'),
      value: !live ? '—' : live.queued > 0 && live.oldestQueuedSeconds !== null ? f.duration(live.oldestQueuedSeconds) : t('processing.summaryNoWait'),
    },
    { key: 'failed', label: t('processing.summaryFailed', { hours: 24 }), value: failedLast24h === null ? '—' : formatStat(failedLast24h, locale), href: '/media/processing?status=failed' },
  ];

  return (
    <section aria-label={t('processing.summaryLabel')} className="mb-5" data-testid="processing-summary" data-stale={stale ? 'true' : undefined}>
      <dl className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {tiles.map((tile) => (
          <div key={tile.key} className="rounded-lg border border-border bg-surface px-4 py-3 min-w-0" data-testid={`processing-summary-${tile.key}`}>
            <dt className="text-xs text-fg-muted [overflow-wrap:anywhere]">
              {tile.href ? <Link href={tile.href} className={linkClass}>{tile.label}</Link> : tile.label}
            </dt>
            <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums [overflow-wrap:anywhere]">{tile.value}</dd>
          </div>
        ))}
      </dl>
      {stale && <p className="mt-2 text-xs text-danger-fg" data-testid="processing-summary-stale">{t('mediaDelivery.liveStale')}</p>}
    </section>
  );
}
