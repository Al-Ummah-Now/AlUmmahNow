import { numberFormat, STATUS_COMPONENTS } from '@al-ummah/shared-types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { type MessageKey } from '@/i18n/translate';
import { cardClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { getCostDatabases, getDatabaseLocations } from '@/lib/api/costs';
import { DatabaseCapacityGauge } from '@/components/capacity/DatabaseCapacityGauge';
import { DatabaseLocations } from '@/components/capacity/DatabaseLocations';
import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import { CellTime, CellValue } from '@/components/list/Cell';
import { opsFormats } from '../../operations/model';
import { loadOverview } from '../load';

export const dynamic = 'force-dynamic';

const STATE_CLASS: Record<string, string> = {
  operational: 'text-success-fg',
  degraded: 'text-warning-fg',
  partial: 'text-warning-fg',
  major: 'text-danger-fg',
};

/** Status › Checks: database capacity and places (internal, never on the public page) and what every check sees now. */
export default async function StatusChecksPage() {
  if (!(await requireTab('/status', 'checks'))) return null;
  const [{ t, locale }, { overview, failed }, databases, locations] = await Promise.all([
    getI18n(),
    loadOverview(),
    getCostDatabases().catch((error) => {
      logger.error('[status] Failed to load database capacity', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
    getDatabaseLocations().catch((error) => {
      logger.error('[status] Failed to load where the databases run', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }),
  ]);
  const percent = (v: number) => numberFormat(locale, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  const name = (id: string) => STATUS_COMPONENTS.find((c) => c.id === id)?.[locale === 'ar' ? 'ar' : 'en'] ?? id;
  return (
    <>
      <DatabaseCapacityGauge data={databases} t={t} f={opsFormats(locale)} testId="status-capacity" />
      <DatabaseLocations locations={locations} t={t} />
      {overview ? (
        <HelpCard help="status.checks" className={cardClass} aria-labelledby="status-checks-title" data-testid="status-checks">
          <h2 id="status-checks-title" className="text-lg font-semibold text-fg mb-1">{t('statusPage.checks.title')}</h2>
          <p className="text-sm text-fg-muted mb-3">{t('statusPage.checks.note')}</p>
          {overview.checks.length === 0 && <p className="text-fg-muted mb-3">{t('statusPage.checks.empty')}</p>}
          {(['public', 'internal'] as const).map((group) => (
            <div key={group} className="relative overflow-x-auto mb-4" data-testid={`status-checks-${group}`}>
              <h3 className="font-semibold text-fg mt-2">{t(`statusPage.checks.${group}`)}</h3>
              <p className="text-sm text-fg-muted mb-2">{t(`statusPage.checks.${group}Note`)}</p>
              <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
                <caption className="sr-only">{t(`statusPage.checks.${group}`)}</caption>
                <thead {...stackTable.rowgroup}>
                  <tr {...stackTable.row} className="text-fg-muted">
                    <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.checks.component')}</th>
                    <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.checks.state')}</th>
                    <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.checks.since')}</th>
                    <th scope="col" {...stackTable.columnheader} className="p-2 text-end font-medium">{t('statusPage.checks.uptime')}</th>
                    <th scope="col" {...stackTable.columnheader} className="p-2 text-start font-medium">{t('statusPage.checks.detail')}</th>
                  </tr>
                </thead>
                <tbody {...stackTable.rowgroup}>
                  {STATUS_COMPONENTS.filter((c) => c.public === (group === 'public')).map((c) => {
                    const row = overview.checks.find((x) => x.component === c.id);
                    const up = overview.uptime90?.[c.id];
                    return (
                      <tr {...stackTable.row} key={c.id} className="border-t border-border" data-testid="status-check-row" data-component={c.id} data-public={c.public ? 'true' : 'false'} data-state={row?.state ?? 'none'}>
                        <th scope="row" {...stackTable.rowheader} className="p-2 text-start font-normal text-fg">{name(c.id)}</th>
                        <td {...stackTable.cell(t('statusPage.checks.state'))} className={`p-2 font-medium ${row ? STATE_CLASS[row.state] : 'text-fg-muted'}`}>{row ? <Tip help="status.state">{t(`statusPage.states.${row.state}` as MessageKey)}</Tip> : '—'}</td>
                        <td {...stackTable.cell(t('statusPage.checks.since'))} className="p-2 whitespace-nowrap text-fg-muted">{row ? <CellTime value={row.since} /> : '—'}</td>
                        <td {...stackTable.cell(t('statusPage.checks.uptime'))} className="p-2 text-end tabular-nums text-fg-muted">{typeof up === 'number' ? <Tip help="status.uptime">{percent(up)}</Tip> : '—'}</td>
                        <td {...stackTable.cell(t('statusPage.checks.detail'))} className="p-2 text-fg-muted break-words" dir="ltr"><CellValue value={row?.detail} kind="error" /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ))}
        </HelpCard>
      ) : failed}
    </>
  );
}
