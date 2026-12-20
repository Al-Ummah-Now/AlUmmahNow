import Link from '@/components/AppLink';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { formatNumber, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { LocalTime } from '@/components/LocalTime';
import { stackTable } from '@/components/stack-table';
import { TruncatedName } from '@/components/TruncatedName';
import { PLAYBACK_FAILURE_DAYS, playbackFailuresHref, statusList } from '@/components/media/PlaybackFailures';
import { getPlaybackFailureVideos } from '@/lib/api/admin';
import { logger } from '@/lib/logger';
import type { PlaybackFailureSplit } from '@al-ummah/shared-types';

export const dynamic = 'force-dynamic';

const WHO = ['all', 'viewer', 'bot-only'] as const;
type Who = (typeof WHO)[number];

const pill = (active: boolean) =>
  `rounded-full border px-3 py-1 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${active ? 'border-accent bg-surface-hover text-fg font-medium' : 'border-border text-fg-muted hover:text-fg'}`;

function Count({ part, t, locale }: { part: PlaybackFailureSplit['viewer']; t: Translator; locale: Locale }) {
  if (!part.total) return <span className="text-fg-muted">{formatNumber(0, locale)}</span>;
  return (
    <span>
      <span className="font-medium tabular-nums">{formatNumber(part.total, locale)}</span>{' '}
      <span className="text-fg-muted">({statusList(part.byStatus, locale, t('playbackFailures.noStatus'), t('common.listSep'))})</span>
    </span>
  );
}

/**
 * Media › Playback failures (owner 2026-12-20): every video a player gave up on in the last 30 days,
 * real viewers against bots and crawlers. Real-viewer videos come first and are on the Errors page
 * too; bot-only videos are listed here only, marked Quiet. Each opens its request and response.
 */
export default async function PlaybackFailureVideosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!(await requireTab('/media', 'playback-failures'))) return null;
  const { t, locale } = await getI18n();
  const raw = (await searchParams).who;
  const who: Who = WHO.includes(raw as Who) ? (raw as Who) : 'all';
  let data;
  try {
    const result = await getPlaybackFailureVideos(who);
    data = result.ok ? result.data : null;
  } catch (error) {
    logger.error('[media] Failed to load the playback failures', { error: error instanceof Error ? error.message : String(error) });
    data = null;
  }
  const days = formatNumber(PLAYBACK_FAILURE_DAYS, locale);
  return (
    <HelpCard help="media.playback-failure-videos" className={cardClass} aria-labelledby="playback-videos-heading" data-testid="playback-failure-videos">
      <h2 id="playback-videos-heading" className="text-lg font-semibold text-fg">{t('playbackFailures.listTitle')}</h2>
      <p className="mt-1 text-sm text-fg-muted">{t('playbackFailures.listIntro', { days })}</p>
      <nav aria-label={t('playbackFailures.whoLabel')} className="mt-3 flex flex-wrap gap-2" data-testid="playback-who">
        {WHO.map((w) => (
          <Link key={w} href={w === 'all' ? '/media/playback-failures' : `/media/playback-failures?who=${w}`} className={pill(w === who)} aria-current={w === who ? 'page' : undefined}>
            {t(`playbackFailures.who.${w}`)}
          </Link>
        ))}
      </nav>
      {!data ? (
        <ErrorAlert testId="playback-videos-error">{t('playbackFailures.loadFailed')}</ErrorAlert>
      ) : (
        <>
          <p className="mt-3 text-sm text-fg" data-testid="playback-videos-counts">
            {t('playbackFailures.counts', { videos: formatNumber(data.counts.videos, locale), viewerAny: formatNumber(data.counts.viewerAny, locale), botOnly: formatNumber(data.counts.botOnly, locale) })}
          </p>
          {data.items.length === 0 ? (
            <p className="mt-3 text-sm text-fg-muted" data-testid="playback-videos-empty">{t(who === 'all' ? 'playbackFailures.listEmpty' : 'playbackFailures.listEmptyWho', { days })}</p>
          ) : (
            <div className="relative mt-3">
            <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
              <thead {...stackTable.rowgroup}>
                <tr {...stackTable.row} className="border-b border-border text-fg-muted">
                  <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('playbackFailures.colVideo')}</th>
                  <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('playbackFailures.colViewers')}</th>
                  <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('playbackFailures.colBots')}</th>
                  <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('playbackFailures.colLast')}</th>
                  <th {...stackTable.columnheader} scope="col" className="py-2 text-start">{t('playbackFailures.colOpen')}</th>
                </tr>
              </thead>
              <tbody {...stackTable.rowgroup}>
                {data.items.map((v) => {
                  const quiet = v.split.viewer.total === 0;
                  return (
                    <tr key={v.videoId} {...stackTable.row} className="border-b border-border align-top" data-testid="playback-video" data-quiet={quiet ? 'true' : undefined}>
                      <th {...stackTable.rowheader} scope="row" className="max-w-0 py-2 pe-4 text-start font-normal md:w-[34%]">
                        <span className="block font-medium text-fg"><bdi>{v.title ?? t('playbackFailures.untitled')}</bdi></span>
                        <span className="block text-xs text-fg-muted"><TruncatedName name={v.videoId} /></span>
                        {quiet && (
                          <Tip help="media.playback-quiet" className="mt-1 inline-block rounded-full border border-border px-2 text-xs text-fg-muted" data-testid="playback-quiet">
                            {t('playbackFailures.quietTag')}
                          </Tip>
                        )}
                      </th>
                      <td {...stackTable.cell(t('playbackFailures.colViewers'))} className="py-2 pe-4"><Count part={v.split.viewer} t={t} locale={locale} /></td>
                      <td {...stackTable.cell(t('playbackFailures.colBots'))} className="py-2 pe-4"><Count part={v.split.bot} t={t} locale={locale} /></td>
                      <td {...stackTable.cell(t('playbackFailures.colLast'))} className="py-2 pe-4"><LocalTime value={v.lastAt} withTime /></td>
                      <td {...stackTable.cell(t('playbackFailures.colOpen'))} className="py-2">
                        <Link href={playbackFailuresHref(v.videoId)} className={linkClass} data-testid="playback-video-open">{t('playbackFailures.open')}</Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>
          )}
        </>
      )}
    </HelpCard>
  );
}
