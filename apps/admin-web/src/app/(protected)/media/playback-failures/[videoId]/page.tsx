import { notFound } from 'next/navigation';
import { getI18n } from '@/i18n/server';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { BackLink } from '@/components/content/parts';
import { PLAYBACK_FAILURE_DAYS, PlaybackSplit, RequestResponse } from '@/components/media/PlaybackFailures';
import { tryPlaybackFailures } from '@/lib/api/playback-failures';
import { TruncatedName } from '@/components/TruncatedName';
import { requireTab } from '@/lib/area-access';
import { PLAYBACK_FAILURES_PER_VIDEO_MAX } from '@/lib/playback-failures';

export const dynamic = 'force-dynamic';

const VIDEO_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Every recorded playback failure of one video (newest 20, last 30 days), linked from its Errors
 * item: who saw it and, per attempt, the request and the CDN's answer (owner 2026-12-20).
 */
export default async function PlaybackFailuresPage({ params }: { params: Promise<{ videoId: string }> }) {
  const { videoId } = await params;
  if (!(await requireTab('/media', 'playback-failures'))) return null;
  const { t, locale } = await getI18n();
  if (!VIDEO_ID.test(videoId)) notFound();
  const view = await tryPlaybackFailures(videoId);
  return (
    <div className="space-y-4" data-testid="playback-failures-page">
      <BackLink href="/media/playback-failures" label={t('playbackFailures.backToList')} />
      <HelpCard help="errors.playback-failures" className={cardClass} aria-labelledby="playback-failures-heading">
        <h2 id="playback-failures-heading" className="text-lg font-semibold text-fg">{t('playbackFailures.title')}</h2>
        {view?.title && <p className="mt-1 font-medium text-fg" dir="auto" data-testid="playback-failures-title">{view.title}</p>}
        <div className="mt-1 flex min-w-0 items-baseline gap-1 text-sm text-fg-muted">
          <span className="shrink-0">{t('playbackFailures.video')}:</span>
          <span className="min-w-0 flex-1 font-mono text-xs"><TruncatedName name={videoId} /></span>
        </div>
        <p className="mt-1 text-sm text-fg-muted">{t('playbackFailures.intro', { max: formatNumber(PLAYBACK_FAILURES_PER_VIDEO_MAX, locale), days: formatNumber(PLAYBACK_FAILURE_DAYS, locale) })}</p>
        <p className="mt-1 text-sm text-fg-muted">{t('playbackFailures.quiet')}</p>
        {!view ? (
          <ErrorAlert testId="playback-failures-error">{t('playbackFailures.loadFailed')}</ErrorAlert>
        ) : (
          <div className="mt-3 space-y-4">
            <PlaybackSplit split={view.split} t={t} locale={locale} />
            {view.items.length === 0 ? (
              <p className="text-sm text-fg-muted" data-testid="playback-failures-empty">{t('playbackFailures.empty', { days: formatNumber(PLAYBACK_FAILURE_DAYS, locale) })}</p>
            ) : (
              <ol className="space-y-4 divide-y divide-border">
                {view.items.map((item) => (
                  <li key={item.id} className="pt-4 first:pt-0">
                    <RequestResponse item={item} t={t} locale={locale} />
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}
      </HelpCard>
    </div>
  );
}
