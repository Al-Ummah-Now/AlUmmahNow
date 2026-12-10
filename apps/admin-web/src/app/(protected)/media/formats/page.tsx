import Link from '@/components/AppLink';
import { getLatestVideoFormatRun, listFlaggedVideoFormats } from '@/lib/api/admin';
import type { FlaggedVideoList, VideoFormatRunView } from '@/lib/api/types';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import type { MessageKey } from '@/i18n/translate';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { RunBackfill, SetFormatButtons } from './VideoFormatActions';

import { LocalTime } from '@/components/LocalTime';
import { Sep } from '@/components/Sep';
import { stackTable } from '@/components/stack-table';
import { Tip } from '@/components/help/Tip';
import { HelpCard } from '@/components/help/HelpCard';
export const dynamic = 'force-dynamic';

const PAGE = 25;
const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';

const TOTALS: Array<[keyof VideoFormatRunView['totals'], MessageKey]> = [
  ['scanned', 'videoFormats.totalScanned'],
  ['shorts', 'videoFormats.totalShorts'],
  ['videos', 'videoFormats.totalVideos'],
  ['becameShorts', 'videoFormats.totalBecameShorts'],
  ['becameVideos', 'videoFormats.totalBecameVideos'],
  ['overrides', 'videoFormats.totalOverrides'],
  ['dimensionsStored', 'videoFormats.totalDimensions'],
  ['rechecking', 'videoFormats.totalRechecking'],
  ['flagged', 'videoFormats.totalFlagged'],
  ['errors', 'videoFormats.totalErrors'],
];

/** Media pipeline › Formats, Short vs video: backfill runs and the videos an admin must classify by hand. */
export default async function VideoFormatsPage({ searchParams }: { searchParams: Promise<{ offset?: string }> }) {
  if (!(await requireTab('/media', 'formats'))) return null;
  const { t, locale } = await getI18n();
  const offset = Math.max(0, Number((await searchParams).offset) || 0);
  let run: VideoFormatRunView | null = null;
  let flagged: FlaggedVideoList | null = null;
  let failed = false;
  try {
    [run, flagged] = await Promise.all([getLatestVideoFormatRun(), listFlaggedVideoFormats(PAGE, offset)]);
  } catch (e) {
    failed = true;
    logger.error('[video-formats] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }

  return (
    <div>
      <div className="mb-8">
        <h2 className="text-xl font-semibold text-fg">{t('videoFormats.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('videoFormats.subtitle')}</p>
      </div>
      {failed && <ErrorAlert testId="video-formats-error">{t('errors.loadVideoFormats')}</ErrorAlert>}

      <HelpCard help="media.formats" className={`${cardClass} mb-8`} aria-labelledby="vf-run" data-testid="video-formats-run">
        <h2 id="vf-run" className="text-lg font-semibold text-fg mb-2">{t('videoFormats.runTitle')}</h2>
        <p className="text-fg-muted text-sm mb-4">{t('videoFormats.runHelp')}</p>
        <RunBackfill />
        {run ? (
          <div className="mt-6" data-testid="video-formats-latest" data-status={run.status} data-dry-run={run.dryRun}>
            <p className="text-sm text-fg mb-4">
              {t('videoFormats.status')}: <strong>{run.status === 'done' ? t('videoFormats.statusDone') : t('videoFormats.statusRunning')}</strong>
              <Sep />
              {run.dryRun ? t('videoFormats.kindDry') : t('videoFormats.kindApply')}
              <Sep />
              {t('videoFormats.startedAt')} <LocalTime value={run.startedAt} withTime />
              <Sep />
              {t('videoFormats.pages')} {formatNumber(run.pagesDone, locale)}
            </p>
            {run.lastError && <ErrorAlert testId="video-formats-run-error">{`${t('videoFormats.lastError')}: ${run.lastError}`}</ErrorAlert>}
            <dl className="grid grid-cols-2 sm:grid-cols-5 gap-4">
              {TOTALS.map(([key, label]) => (
                <div key={key} data-testid={`video-formats-total-${key}`} data-value={run!.totals[key]}>
                  <dt className="text-fg-muted text-xs font-medium">{t(label)}</dt>
                  <dd className="text-2xl font-bold text-fg">{formatNumber(run!.totals[key], locale)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : (
          !failed && <p className="mt-6 text-fg-muted text-sm" data-testid="video-formats-no-run">{t('videoFormats.noRun')}</p>
        )}
      </HelpCard>

      <section aria-labelledby="vf-flagged" data-testid="video-formats-flagged">
        <h2 id="vf-flagged" className="text-lg font-semibold text-fg mb-1">{t('videoFormats.flaggedTitle')}</h2>
        <p className="text-fg-muted text-sm mb-4">{t('videoFormats.flaggedHelp')}</p>
        {flagged && flagged.total === 0 && (
          <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="video-formats-flagged-none">{t('videoFormats.flaggedNone')}</div>
        )}
        {flagged && flagged.total > 0 && (
          <>
            <p className="text-sm text-fg-muted mb-2">{t('videoFormats.flaggedCount', { count: formatNumber(flagged.total, locale) })}</p>
            <div
              className="relative bg-surface border border-border rounded-lg overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              role="region"
              aria-label={t('videoFormats.flaggedTitle')}
              tabIndex={0}
            >
              <table {...stackTable.table} className={`w-full ${stackTable.className}`}>
                <thead {...stackTable.rowgroup} className="bg-surface-2">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('videoFormats.colVideo')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('videoFormats.colLength')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('videoFormats.colSize')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('videoFormats.colReason')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('videoFormats.colAction')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup} className="divide-y divide-border">
                  {flagged.items.map((v) => (
                    <tr {...stackTable.row} key={v.id} data-testid="video-formats-flagged-row" data-video-id={v.id}>
                      <td {...stackTable.cell(t('videoFormats.colVideo'))} className="px-4 py-3 text-fg">
                        <div className="font-medium">{v.title || v.id}</div>
                        <Tip as="div" text={v.id} className="text-xs text-fg-muted font-mono truncate" dir="ltr">{v.id}</Tip>
                      </td>
                      <td {...stackTable.cell(t('videoFormats.colLength'))} className="px-4 py-3 text-fg whitespace-nowrap"><span dir="ltr">{v.duration ? `${formatNumber(Math.round(v.duration), locale)} s` : t('videoFormats.unknown')}</span></td>
                      <td {...stackTable.cell(t('videoFormats.colSize'))} className="px-4 py-3 text-fg whitespace-nowrap"><span dir="ltr">{v.width && v.height ? `${v.width}×${v.height}` : t('videoFormats.unknown')}</span></td>
                      <td {...stackTable.cell(t('videoFormats.colReason'))} className="px-4 py-3 text-fg-muted text-sm">{v.formatIssue?.reason}</td>
                      <td {...stackTable.cell(t('videoFormats.colAction'))} className="px-4 py-3"><SetFormatButtons id={v.id} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <nav className="flex gap-4 mt-4" aria-label={t('videoFormats.flaggedTitle')}>
              {offset > 0 && <Link className={linkClass} href={`/media/formats?offset=${Math.max(0, offset - PAGE)}`}>{t('videoFormats.previous')}</Link>}
              {offset + PAGE < flagged.total && <Link className={linkClass} href={`/media/formats?offset=${offset + PAGE}`}>{t('videoFormats.next')}</Link>}
            </nav>
          </>
        )}
      </section>
    </div>
  );
}
