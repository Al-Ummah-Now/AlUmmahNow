'use client';

import { useId } from 'react';
import type { AgentClientUsage } from '@/lib/api/agents';
import { useLanguage } from '@/i18n/I18nProvider';
import { formatNumber } from '@/i18n/translate';
import { cardClass, ErrorAlert } from '@/components/ui';
import { Chip, EmptyState, dangerButtonClass } from '@/components/content/parts';
import { stackTable } from '@/components/stack-table';
import { useAgentBlock, type SetAgentBlock } from './useAgentBlock';
import { appLabel } from './app-label';
import { HelpCard } from '@/components/help/HelpCard';
import { CellRich, CellTime, CellValue } from '@/components/list/Cell';

const TH = 'text-start px-3 sm:px-4 py-3 text-fg-muted font-medium whitespace-nowrap text-sm';
const TD = 'px-3 sm:px-4 py-3 align-top text-sm';
const DAY = 86_400_000;

/** Which apps called the videos API for people in the last days, with Block for each. */
export function AgentUsageTable({ usage, blockedClients, canManage, setBlock }: { usage: { days: number; clients: AgentClientUsage[] } | null; blockedClients: string[]; canManage: boolean; setBlock: SetAgentBlock }) {
  const { t, locale } = useLanguage();
  const ids = useId();
  const { change, busy, error } = useAgentBlock(setBlock);
  const n = (value: number) => formatNumber(value, locale);
  return (
    <HelpCard help="operations.agent-usage" className={cardClass} aria-labelledby={`${ids}-title`} data-testid="agent-usage">
      <h2 id={`${ids}-title`} className="text-lg font-semibold text-fg mb-1">{t('agents.usageTitle')}</h2>
      <p className="text-sm text-fg-muted mb-4 max-w-prose">{t('agents.usageHint', { days: usage?.days ?? 7 })}</p>
      {error && <ErrorAlert testId="agent-usage-error">{error}</ErrorAlert>}
      {usage === null ? (
        <ErrorAlert testId="agent-usage-failed">{t('agents.usageLoadFailed')}</ErrorAlert>
      ) : usage.clients.length === 0 ? (
        <EmptyState>{t('agents.usageEmpty')}</EmptyState>
      ) : (
        <div className="relative border border-border rounded-lg overflow-x-auto">
          <table {...stackTable.table} className={`w-full ${stackTable.className}`} data-testid="agent-usage-table">
            <caption className="sr-only">{t('agents.usageTitle')}</caption>
            <thead {...stackTable.rowgroup} className="border-b border-border">
              <tr {...stackTable.row}>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colApp')}</th>
                <th {...stackTable.columnheader} className={`${TH} text-end`} scope="col">{t('agents.colRequests')}</th>
                <th {...stackTable.columnheader} className={`${TH} text-end`} scope="col">{t('agents.colPeople')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col">{t('agents.colLastUsed')}</th>
                <th {...stackTable.columnheader} className={TH} scope="col"><span className="sr-only">{t('content.actions')}</span></th>
              </tr>
            </thead>
            <tbody {...stackTable.rowgroup}>
              {usage.clients.map((c) => {
                const label = appLabel(c.clientId);
                const blocked = blockedClients.includes(c.clientId);
                return (
                  <tr {...stackTable.row} key={c.clientId} className="border-b border-border last:border-0" data-testid="agent-usage-row">
                    <th {...stackTable.rowheader} scope="row" className={`${TD} text-start font-normal`}>
                      <CellRich value={c.clientId} kind="key" className="aun-cell-wrap font-medium text-fg"><span dir="ltr">{label.name}</span></CellRich>
                      {label.detail && <span className="block text-xs font-mono text-fg-muted break-all" dir="ltr">{label.detail}</span>}
                      {blocked && <Chip tone="bad" help="operations.agent-status">{t('agents.blocked')}</Chip>}
                    </th>
                    <td {...stackTable.cell(t('agents.colRequests'))} className={`${TD} text-end tabular-nums`}><CellValue value={n(c.requests)} /></td>
                    <td {...stackTable.cell(t('agents.colPeople'))} className={`${TD} text-end tabular-nums`}><CellValue value={n(c.users)} /></td>
                    <td {...stackTable.cell(t('agents.colLastUsed'))} className={`${TD} text-fg-muted whitespace-nowrap`}>
                      {/* Noon UTC of that day, so the date reads the same in every time zone of the admins */}
                      <CellTime value={c.lastDay * DAY + DAY / 2} />
                    </td>
                    <td {...stackTable.cell(t('content.actions'))} className={`${TD} empty:hidden`}>
                      {canManage && !blocked && (
                        <button type="button" className={dangerButtonClass} disabled={busy !== null} onClick={() => void change('client', c.clientId, true)} data-testid="agent-usage-block">
                          {t('agents.blockApp')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </HelpCard>
  );
}
