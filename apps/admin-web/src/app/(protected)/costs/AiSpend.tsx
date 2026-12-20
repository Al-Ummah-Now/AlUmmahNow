/**
 * Costs › Overview: AI spend by feature this month (admin-api `aiByFeature`, from REPORTS_DB
 * ai_usage_daily), so a feature's own AI cost (Short suggestions, captions, moderation…) is seen
 * next to the rest. Shown only when something was recorded.
 */
import { formatInteger, formatMoney } from '@al-ummah/shared-types';
import type { Translator } from '@/i18n/translate';
import { translateDynamic } from '@/i18n/translate';
import { stackTable } from '@/components/stack-table';
import type { CostsDashboard } from '@/lib/api/costs-types';
import type { OpsFormats } from '../operations/model';
import { sectionNote, sectionTitle } from './sections';
import { HelpCard } from '@/components/help/HelpCard';
import Link from '@/components/AppLink';
import { linkClass } from '@/components/ui';
import { RelatedSettings } from '@/components/settings/RelatedSettings';
import { CellValue } from '@/components/list/Cell';

/** Features whose jobs have their own Operations page: the row links to it (Short suggestions → Shorts jobs). */
const JOBS_PAGE: Record<string, string> = { shorts_suggest: '/operations/shorts-jobs' };

export function AiSpendPanel({ d, t, f, locale }: { d: CostsDashboard; t: Translator; f: OpsFormats; locale: string }) {
  const rows = d.aiByFeature ?? [];
  if (!rows.length) return null;
  const loc = locale as 'en' | 'ar';
  const whole = (v: number) => formatInteger(loc, v);
  // Cents would hide a feature's first calls ($0.0004): below a cent, up to four decimals
  const usd = (v: number) => (v > 0 && v < 0.01 ? formatMoney(loc, v, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).replace(/ /g, '\u00a0') : f.usd(v));
  const th = 'px-3 py-2 text-start text-xs font-medium text-fg-muted';
  const td = 'px-3 py-2 text-sm tabular-nums text-fg';
  return (
    <HelpCard id="costs-ai-spend" help="costs.ai-spend" className="cost-panel min-w-0 p-5 sm:p-6 scroll-mt-24" aria-labelledby="costs-ai-spend-title" data-testid="costs-ai-spend">
      <h2 id="costs-ai-spend-title" className={sectionTitle}>{t('costs.aiSpend.title')}</h2>
      <p className={`${sectionNote} mb-4`}>{t('costs.aiSpend.note')}</p>
      <div className="relative overflow-x-auto rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-focus" tabIndex={0} role="region" aria-labelledby="costs-ai-spend-title">
        <table {...stackTable.table} className={`w-full ${stackTable.className}`}>
          <caption className="sr-only">{t('costs.aiSpend.caption')}</caption>
          <thead {...stackTable.rowgroup}>
            <tr {...stackTable.row}>
              <th scope="col" {...stackTable.columnheader} className={th}>{t('costs.aiSpend.colFeature')}</th>
              <th scope="col" {...stackTable.columnheader} className={th}>{t('costs.aiSpend.colToday')}</th>
              <th scope="col" {...stackTable.columnheader} className={th}>{t('costs.aiSpend.colMonth')}</th>
              <th scope="col" {...stackTable.columnheader} className={th}>{t('costs.aiSpend.colCalls')}</th>
              <th scope="col" {...stackTable.columnheader} className={th}>{t('costs.aiSpend.colNeurons')}</th>
            </tr>
          </thead>
          <tbody {...stackTable.rowgroup}>
            {rows.map((r) => (
              <tr key={r.feature} {...stackTable.row} className="border-t border-border" data-testid={`costs-ai-spend-${r.feature}`}>
                <th scope="row" {...stackTable.rowheader} className={`${td} font-medium`}>
                  <bdi>{translateDynamic(t, 'costs.aiSpend.features', r.feature)}</bdi>
                  {JOBS_PAGE[r.feature] && (
                    <Link href={JOBS_PAGE[r.feature]!} className={`${linkClass} block text-xs font-normal`} data-testid={`costs-ai-spend-jobs-${r.feature}`}>
                      {t('costs.aiSpend.jobsLink')}
                    </Link>
                  )}
                </th>
                <td {...stackTable.cell(t('costs.aiSpend.colToday'))} className={td}><CellValue value={usd(r.todayUsd)} /></td>
                <td {...stackTable.cell(t('costs.aiSpend.colMonth'))} className={td}><CellValue value={usd(r.mtdUsd)} /></td>
                <td {...stackTable.cell(t('costs.aiSpend.colCalls'))} className={td}><CellValue value={whole(r.mtdCalls)} /></td>
                <td {...stackTable.cell(t('costs.aiSpend.colNeurons'))} className={td}><CellValue value={whole(r.mtdNeurons)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <RelatedSettings settingId="costs-ai-spend" className="mt-4" />
    </HelpCard>
  );
}
