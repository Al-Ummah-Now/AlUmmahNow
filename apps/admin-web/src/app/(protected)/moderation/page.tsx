import Link from '@/components/AppLink';
import { listReports } from '@/lib/api/admin';
import type { ListReportsResponse } from '@/lib/api/types';
import { getI18n } from '@/i18n/server';
import { translateDynamic } from '@/i18n/translate';
import { ErrorAlert, StatusChip, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { FilterBar } from './FilterBar';
import { reportText } from './reports/[id]/outcomes';
import { moderationHref, parseModerationFilters } from './filters';
import { TablePager } from '@/components/list/TablePager';
import { tablePageSize } from '@/lib/list/page-size-server';
import { LiveRefresh } from '@/components/LiveRefresh';

import { CellRich, CellTime, CellValue } from '@/components/list/Cell';
import { col } from '@/components/list/columns';
import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const thClass = 'text-start px-4 sm:px-6 py-3 text-fg-muted font-medium whitespace-nowrap';
const isOpenReport = (status: string) => status === 'pending' || status === 'reviewing';

export default async function ModerationPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseModerationFilters(sp);
  const pageSize = await tablePageSize('moderation', sp);
  const { t, locale } = await getI18n();
  const { page } = filters;

  let data: ListReportsResponse | null = null;
  let failed = false;

  try {
    data = await listReports({
      status: filters.status,
      entity_type: filters.entity_type,
      reason: filters.reason,
      entity_id: filters.entity_id,
      reporter_id: filters.reporter_id,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
  } catch (e) {
    failed = true;
    logger.error('[moderation] Failed to load reports', { error: e instanceof Error ? e.message : String(e) });
  }


  return (
    <div>
      <LiveRefresh topics={['moderation']} queues={['reports']} />
      <div className="flex flex-wrap justify-between items-end gap-4 mb-8">
        <div>
          <h1 className="text-3xl font-bold text-fg">{t('moderation.title')}</h1>
          {data && (
            <p className="text-fg-muted mt-1" data-testid="reports-total" data-total={data.total}>
              {data.totalCapped ? t('moderation.totalCountCapped', { count: data.total }) : t('moderation.totalCount', { count: data.total })}
            </p>
          )}
        </div>
        <FilterBar status={filters.status} entityType={filters.entity_type} reason={filters.reason} entityId={filters.entity_id} reporterId={filters.reporter_id} />
      </div>

      {failed && <ErrorAlert testId="reports-error">{t('errors.loadReports')}</ErrorAlert>}

      {data && !!data.openChildSafety && filters.reason !== 'child_safety' && (
        <HelpCard as="div" help="moderation.child-safety-banner" className="bg-danger-bg border border-danger-border text-danger-fg rounded-lg p-4 mb-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-2" role="status" data-testid="child-safety-banner" data-count={data.openChildSafety}>
          <p>
            <span className="font-semibold">{t('moderation.childSafetyOpen', { count: data.openChildSafety })}</span> {t('moderation.childSafetyFirst')}
          </p>
          {/* When it fits beside the text the link is at the banner's top end: me-6 keeps it clear of the "!" */}
          <Link href={moderationHref({ reason: 'child_safety' })} className="me-6 underline font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-focus rounded">
            {t('moderation.childSafetyShow')}
          </Link>
        </HelpCard>
      )}

      {data && data.reports.length === 0 && (
        <div data-help-exempt="an empty state: its text says there is nothing to show" className="bg-surface border border-border rounded-lg p-8 text-center text-fg-muted" data-testid="reports-empty">
          {t('moderation.noReports')}
        </div>
      )}

      {data && data.reports.length > 0 && (
        <>
          <div className="relative bg-surface border border-border rounded-lg">
            <table {...stackTable.table} className={`${stackTable.className} aun-fit w-full`} data-testid="reports-table">
              <caption className="sr-only">{t('moderation.tableCaption')}</caption>
              <thead {...stackTable.rowgroup} className="bg-surface-2">
                <tr {...stackTable.row}>
                  <th scope="col" className={`${thClass} md:w-[24%]`}>{t('moderation.colType')}</th>
                  <th scope="col" className={thClass}>{t('moderation.colReason')}</th>
                  <th scope="col" className={`${thClass} ${col.short}`}>{t('moderation.colStatus')}</th>
                  <th scope="col" className={`${thClass} ${col.date}`}>{t('moderation.colDate')}</th>
                  <th scope="col" className={`${thClass} md:w-24`}>{t('moderation.colActions')}</th>
                </tr>
              </thead>
              <tbody {...stackTable.rowgroup} className="divide-y divide-border">
                {data.reports.map((report) => ({ report, text: reportText(report, locale) })).map(({ report, text }) => (
                  <tr {...stackTable.row} key={report.id} className="hover:bg-surface-hover" data-testid="report-row" data-report-id={report.id}>
                    <td {...stackTable.cell(t('moderation.colType'))} className="px-4 sm:px-6 py-4">
                      <span className="text-fg">{translateDynamic(t, 'entityType', report.entity_type)}</span>
                      <span className="block text-xs text-fg-subtle">
                        <CellValue value={report.entity_id} kind="id" copyTestId="report-entity-copy" />
                      </span>
                    </td>
                    <td {...stackTable.cell(t('moderation.colReason'))} className="px-4 sm:px-6 py-4">
                      {report.reason === 'child_safety' ? (
                        <Tip help="moderation.child-safety-badge" className={`inline-block whitespace-nowrap rounded border px-2 py-0.5 text-sm font-medium ${isOpenReport(report.status) ? 'bg-danger-bg border-danger-border text-danger-fg' : 'border-border text-fg-muted'}`} data-testid="child-safety-badge">
                          {translateDynamic(t, 'reason', report.reason)}
                        </Tip>
                      ) : (
                        <span className="text-fg-muted">{translateDynamic(t, 'reason', report.reason)}</span>
                      )}
                      {report.taken_down && (
                        <span className="block text-xs text-fg-muted max-w-xs" data-testid="report-taken-down">{t('moderation.takenDown')}</span>
                      )}
                      {text && (
                        <span className="block text-xs text-fg-subtle">
                          <CellValue value={text}><bdi>{text}</bdi></CellValue>
                        </span>
                      )}
                    </td>
                    <td {...stackTable.cell(t('moderation.colStatus'))} className="px-4 sm:px-6 py-4">
                      <CellRich value={translateDynamic(t, 'status', report.status)}>
                        <StatusChip status={report.status} label={translateDynamic(t, 'status', report.status)} help="moderation.report-status" />
                      </CellRich>
                    </td>
                    <td {...stackTable.cell(t('moderation.colDate'))} className="px-4 sm:px-6 py-4 text-fg-muted text-sm">
                      <CellTime value={report.created_at} />
                    </td>
                    <td {...stackTable.cell(t('moderation.colActions'))} className="px-4 sm:px-6 py-4">
                      <Link
                        href={`/moderation/reports/${encodeURIComponent(report.id)}`}
                        className={linkClass}
                        aria-label={t('moderation.viewReport', { id: report.id.slice(0, 8) })}
                      >
                        {t('moderation.view')}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <TablePager table="moderation" position={{ kind: 'page', page, total: data.total }} pageSize={pageSize} shown={data.reports.length} />
        </>
      )}
    </div>
  );
}
