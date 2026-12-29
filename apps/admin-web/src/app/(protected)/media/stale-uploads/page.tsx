import { PriorityTabs } from '@/components/PriorityTabs';
import { shownViews } from '@/lib/list/shown-views';
import { getStaleUploads } from '@/lib/api/admin';
import type { StaleUploadsResponse } from '@/lib/api/types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { FILTER_LABEL, STALE_FILTERS, parseStaleFilter, statusQuery, TYPE_LABEL } from './labels';
import { ReaperPanel } from './ReaperPanel';
import { StaleUploadsTable } from './StaleUploadsTable';
import { LiveRefresh } from '@/components/LiveRefresh';
import { TablePager } from '@/components/list/TablePager';
import { pickParams } from '@/components/content/query';
import { tablePageSize } from '@/lib/list/page-size-server';
import { UserName } from '@/components/audit/UserName';

import { stackTable } from '@/components/stack-table';
import { CellTime, CellValue } from '@/components/list/Cell';
export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const thClass = 'text-start px-4 py-3 text-fg-muted font-medium whitespace-nowrap';
const tdClass = 'px-4 py-3 align-top text-sm';

/**
 * Stale uploads: upload placeholders whose bytes never arrived and Bunny
 * videos without a record, found by the upload reaper (api-videos
 * lib/uploads/reaper.ts). Delete now / Keep / Retry and the reaper's mode go
 * through admin-api (videos:uploads + audit) and queue the work.
 */
export default async function StaleUploadsPage({ searchParams }: PageProps) {
  if (!(await requireTab('/media', 'stale-uploads'))) return null;
  const sp = await searchParams;
  const filter = parseStaleFilter(sp.status);
  const cursor = pickParams(sp, { cursor: 'text' }).cursor?.slice(0, 200);
  const pageSize = await tablePageSize('stale-uploads', sp);
  const { t, locale } = await getI18n();

  let data: StaleUploadsResponse | null = null;
  try {
    data = await getStaleUploads({ status: statusQuery(filter), limit: pageSize, cursor });
  } catch (e) {
    logger.error('[stale-uploads] Failed to load', { error: e instanceof Error ? e.message : String(e) });
  }
  const now = Date.now();

  return (
    <div className="space-y-8">
      <LiveRefresh topics={['uploads']} />
      <div>
        <h2 className="text-xl font-semibold text-fg">{t('staleUploads.title')}</h2>
        <p className="text-fg-muted text-sm mt-1 max-w-3xl">{t('staleUploads.subtitle')}</p>
      </div>

      {!data && <ErrorAlert testId="stale-uploads-error">{t('staleUploads.loadFailed')}</ErrorAlert>}

      {data && <ReaperPanel config={data.config} sweep={data.sweep} locale={locale} />}

      {data && (
        <section aria-labelledby="stale-items">
          <h2 id="stale-items" className="sr-only">{t('staleUploads.tableCaption')}</h2>
          <PriorityTabs
            label={t('staleUploads.filterLabel')}
            testId="stale-filters"
            className="mb-4 border-b border-border"
            rowClassName="gap-1"
            tabClassName="inline-flex items-center gap-2 whitespace-nowrap px-3 py-2 -mb-px border-b-2 text-sm font-medium rounded-t focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            currentClassName="border-accent text-fg"
            idleClassName="border-transparent text-fg-muted hover:text-fg hover:border-border"
            tabTestIdPrefix="stale-filter-"
            // Every status is counted over all items (a missing one has none)
            tabs={shownViews(STALE_FILTERS.map((f) => ({ id: f, count: f === 'open' || f === 'all' ? undefined : (data!.counts[f as keyof typeof data.counts] ?? 0) })), (f) => f.id === filter).map((f) => ({
              id: f.id,
              label: t(FILTER_LABEL[f.id]),
              href: f.id === 'open' ? '/media/stale-uploads' : `/media/stale-uploads?status=${f.id}`,
              current: f.id === filter,
              extra: f.count === undefined ? undefined : <span className="tabular-nums opacity-80">{formatNumber(f.count, locale)}</span>,
              extraKey: String(f.count ?? ''),
            }))}
          />
          <StaleUploadsTable key={`${filter} ${cursor ?? ''} ${pageSize}`} items={data.items} locale={locale} now={now} />
          <TablePager table="stale-uploads" position={{ kind: 'cursor', cursor: cursor ?? null, nextCursor: data.nextCursor }} pageSize={pageSize} shown={data.items.length} testId="stale-pager" />
        </section>
      )}

      {data && (
        <section aria-labelledby="stale-deletes">
          <h2 id="stale-deletes" className="text-xl font-semibold text-fg mb-3">{t('staleUploads.deletesTitle')}</h2>
          {data.audit.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="stale-deletes-empty">{t('staleUploads.deletesEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="stale-deletes">
                <caption className="sr-only">{t('staleUploads.deletesTitle')}</caption>
                <thead {...stackTable.rowgroup} className="border-b border-border">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colWhen')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colVideo')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colType')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colBy')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colMode')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colResult')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {data.audit.map((row) => (
                    <tr {...stackTable.row} key={row.key} className="border-b border-border last:border-0">
                      <td {...stackTable.cell(t('staleUploads.colWhen'))} className={tdClass}><CellTime value={row.at} /></td>
                      <td {...stackTable.cell(t('staleUploads.colVideo'))} className={tdClass}><CellValue value={row.videoId} kind="id" /></td>
                      <td {...stackTable.cell(t('staleUploads.colType'))} className={tdClass}><CellValue value={t(TYPE_LABEL[row.target])} /></td>
                      <td {...stackTable.cell(t('staleUploads.colBy'))} className={tdClass}>{row.actor ? <UserName id={row.actor} showEmail={false} copy /> : '—'}</td>
                      <td {...stackTable.cell(t('staleUploads.colMode'))} className={tdClass}><CellValue value={row.force ? t('staleUploads.deleteNow') : row.mode === 'live' ? t('staleUploads.modeLive') : t('staleUploads.modeDryRun')} /></td>
                      <td {...stackTable.cell(t('staleUploads.colResult'))} className={tdClass}><CellValue value={row.state !== 'done' ? t('staleUploads.resultStarted') : row.bunnyDeleted ? t('staleUploads.resultDone') : t('staleUploads.resultMarked')} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {data && (
        <section aria-labelledby="stale-dead">
          <h2 id="stale-dead" className="text-xl font-semibold text-fg mb-3">{t('staleUploads.deadTitle')}</h2>
          {data.deadLetters.length === 0 ? (
            <div data-help-exempt="an empty state: its text says there is nothing to show" className={`${cardClass} text-center text-fg-muted`} data-testid="stale-dead-empty">{t('staleUploads.deadEmpty')}</div>
          ) : (
            <div className="relative bg-surface border border-border rounded-lg overflow-x-auto">
              <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="stale-dead">
                <caption className="sr-only">{t('staleUploads.deadTitle')}</caption>
                <thead {...stackTable.rowgroup} className="border-b border-border">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colWhen')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colVideo')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colReason')}</th>
                    <th {...stackTable.columnheader} className={thClass} scope="col">{t('staleUploads.colAttempts')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {data.deadLetters.map((d) => (
                    <tr {...stackTable.row} key={d.id} className="border-b border-border last:border-0">
                      <td {...stackTable.cell(t('staleUploads.colWhen'))} className={tdClass}><CellTime value={d.receivedAt} /></td>
                      <td {...stackTable.cell(t('staleUploads.colVideo'))} className={tdClass}><CellValue value={d.videoId} kind="id" /></td>
                      <td {...stackTable.cell(t('staleUploads.colReason'))} className={tdClass}><CellValue value={d.failureReason} kind="error" /></td>
                      <td {...stackTable.cell(t('staleUploads.colAttempts'))} className={tdClass}><CellValue value={formatNumber(d.attempts, locale)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
