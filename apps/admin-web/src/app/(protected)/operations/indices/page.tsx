import { getIndexStatus } from '@/lib/api/admin';
import type { IndexStats } from '@/lib/api/types';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { formatNumber } from '@/i18n/translate';
import { ErrorAlert, cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';

import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { TruncatedName } from '@/components/TruncatedName';
import { CellTime, CellValue } from '@/components/list/Cell';
export const dynamic = 'force-dynamic';

const thClass = 'text-start px-4 sm:px-6 py-3 text-fg-muted font-medium whitespace-nowrap';

/** Operations › Indices: how fresh each precomputed video section index is. Every admin reads it. */
export default async function IndicesPage() {
  if (!(await requireTab('/operations', 'indices'))) return null;
  const { t, locale } = await getI18n();
  let stats: IndexStats | null = null;
  let failed = false;

  try {
    stats = await getIndexStatus();
  } catch (e) {
    failed = true;
    logger.error('[indices] Failed to load index status', { error: e instanceof Error ? e.message : String(e) });
  }

  return (
    <div>
      <div className="mb-8">
        <h2 className="text-xl font-semibold text-fg">{t('indices.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('indices.subtitle')}</p>
      </div>

      {failed && <ErrorAlert testId="indices-error">{t('errors.loadIndices')}</ErrorAlert>}

      {stats && (
        <>
          <dl className="grid grid-cols-1 sm:grid-cols-3 gap-6 mb-8">
            <HelpCard as="div" dl help="operations.indices-total" className={cardClass} data-testid="indices-total-videos">
              <dt className="text-fg-muted text-sm font-medium">{t('indices.totalVideos')}</dt>
              <dd className="text-3xl font-bold text-fg mt-2" data-value={stats.totalVideos} data-counted={stats.totalVideosCounted === false ? 'false' : 'true'}>
                {stats.totalVideosCounted === false ? (
                  <span className="block text-sm leading-relaxed font-normal text-fg-muted">{t('indices.notCounted')}</span>
                ) : (
                  formatNumber(stats.totalVideos, locale)
                )}
              </dd>
            </HelpCard>
          </dl>

          {stats.indices.length === 0 ? (
            <div className={`${cardClass} text-center text-fg-muted`} data-testid="indices-empty" data-help-exempt="the empty state of the indices list">
              {t('indices.none')}
            </div>
          ) : (
            // Focusable so keyboard users can scroll the table on narrow screens
            <div
              className="relative bg-surface border border-border rounded-lg overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              role="region"
              aria-label={t('indices.tableCaption')}
              tabIndex={0}
            >
              <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="indices-table">
                <caption className="sr-only">{t('indices.tableCaption')}</caption>
                <thead {...stackTable.rowgroup} className="bg-surface-2">
                  <tr {...stackTable.row}>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('indices.colName')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('indices.colCount')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('indices.colUpdated')}</th>
                    <th {...stackTable.columnheader} scope="col" className={thClass}>{t('indices.colState')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup} className="divide-y divide-border">
                  {stats.indices.map((index) => (
                    <tr {...stackTable.row} key={index.name} data-testid="index-row" data-index={index.name}>
                      <td {...stackTable.cell(t('indices.colName'))} className="px-4 sm:px-6 py-4 font-mono text-sm text-fg"><TruncatedName name={index.name} /></td>
                      <td {...stackTable.cell(t('indices.colCount'))} className="px-4 sm:px-6 py-4 text-fg"><CellValue value={formatNumber(index.count, locale)} /></td>
                      <td {...stackTable.cell(t('indices.colUpdated'))} className="px-4 sm:px-6 py-4 text-fg-muted text-sm whitespace-nowrap">
                        <CellTime value={index.lastUpdated} />
                      </td>
                      <td {...stackTable.cell(t('indices.colState'))} className="px-4 sm:px-6 py-4">
                        <Tip
                          help="operations.index-state"
                          className={`px-2 py-1 rounded text-sm font-medium ${
                            index.stale
                              ? 'bg-chip-pending-bg text-chip-pending-fg'
                              : 'bg-chip-resolved-bg text-chip-resolved-fg'
                          }`}
                        >
                          {index.stale ? t('indices.stale') : t('indices.fresh')}
                        </Tip>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
