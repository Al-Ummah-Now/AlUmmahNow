import { getAbuseSummary, ABUSE_ENVS, ABUSE_KINDS, type AbuseEnv, type AbuseSummary } from '@/lib/api/abuse';
import { requireTab } from '@/lib/area-access';
import { ANALYTICS_CODES, analyticsLoadProblem, type AnalyticsLoadProblem } from '@/lib/api/analytics-state';
import { PanelState } from '@/components/PanelState';
import { getI18n } from '@/i18n/server';
import { type MessageKey } from '@/i18n/translate';
import { cardClass, fieldClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { numberFormat } from '@al-ummah/shared-types';
import { Select } from '@/components/select/Select';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { stackTable } from '@/components/stack-table';
import { RelatedSettings, SETTING_SECTION_CLASS, settingAnchorId } from '@/components/settings';
import { HelpCard } from '@/components/help/HelpCard';
import { TruncatedName } from '@/components/TruncatedName';
import { CellValue } from '@/components/list/Cell';
export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const HOURS = [24, 168] as const;

/**
 * Operations › Bot protection (docs/features/bot-protection.md): Cloudflare Turnstile outcomes and rate-limit refusals
 * per endpoint, from the Analytics Engine counters every Worker writes. Aggregates only, cached
 * 5 minutes by admin-api; no D1. Admins (ops:read).
 */
export default async function AbusePage({ searchParams }: PageProps) {
  if (!(await requireTab('/operations', 'abuse'))) return null;
  const { t, locale } = await getI18n();

  const params = await searchParams;
  const envParam = typeof params.env === 'string' ? params.env : 'production';
  const env: AbuseEnv = (ABUSE_ENVS as string[]).includes(envParam) ? (envParam as AbuseEnv) : 'production';
  const hours = params.hours === '168' ? 168 : 24;

  let summary: AbuseSummary | null = null;
  let problem: AnalyticsLoadProblem | null = null;
  try {
    summary = await getAbuseSummary(env, hours);
  } catch (error) {
    problem = analyticsLoadProblem(error);
    // admin-api already logged a refused read and flagged it on the Errors page; only the unexpected is an error here
    const log = problem.kind === 'failed' ? logger.error : logger.warn;
    log('[abuse] Failed to load the counters', { kind: problem.kind, error: error instanceof Error ? error.message : String(error) });
  }
  const retryHref = `/operations/abuse?${new URLSearchParams({ env, hours: String(hours) })}`;
  const number = (n: number) => numberFormat(locale).format(n);
  const kindLabel = (kind: string) =>
    (ABUSE_KINDS as readonly string[]).includes(kind) ? t(`abusePage.kinds.${kind}` as MessageKey) : kind;

  return (
    <div>
      <div className="mb-6 max-w-3xl">
        <h2 className="text-xl font-semibold text-fg">{t('abusePage.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('abusePage.subtitle', { hours })}</p>
      </div>

      <form method="get" className="mb-6 flex flex-wrap items-end gap-3" data-testid="abuse-filters">
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('abusePage.environment')}
          <Select name="env" defaultValue={env} className={fieldClass} data-testid="abuse-env">
            {ABUSE_ENVS.map((e) => (
              <option key={e} value={e}>{t(`analyticsPanel.envs.${e}` as MessageKey)}</option>
            ))}
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('abusePage.window')}
          <Select name="hours" defaultValue={String(hours)} className={fieldClass} data-testid="abuse-hours">
            {HOURS.map((h) => (
              <option key={h} value={h}>{t(h === 24 ? 'abusePage.hours24' : 'abusePage.hours168')}</option>
            ))}
          </Select>
        </label>
        <button type="submit" className={secondaryButtonClass}>{t('abusePage.show')}</button>
      </form>

      {problem?.kind === 'not_configured' && (
        <PanelState tone="setup" testId="abuse-not-configured" title={t('abusePage.notConfiguredTitle')} body={t('abusePage.notConfigured')} codes={ANALYTICS_CODES} action={{ label: t('analyticsPanel.retry'), href: retryHref }} />
      )}
      {problem?.kind === 'unavailable' && (
        <PanelState
          tone="problem"
          testId="abuse-unavailable"
          reason={problem.reason}
          title={t('abusePage.unavailableTitle')}
          body={t(`analyticsPanel.reasons.${problem.reason}` as MessageKey)}
          codes={ANALYTICS_CODES}
          note={problem.ref ? t('analyticsPanel.flagged') : undefined}
          action={{ label: t('analyticsPanel.retry'), href: retryHref }}
          reference={problem.ref ? { label: t('analyticsPanel.reference'), ref: problem.ref, linkLabel: t('analyticsPanel.openErrors') } : undefined}
        />
      )}
      {problem?.kind === 'failed' && (
        <PanelState tone="problem" testId="abuse-load-error" title={t('abusePage.unavailableTitle')} body={t('abusePage.loadFailed')} action={{ label: t('analyticsPanel.retry'), href: retryHref }} />
      )}
      {summary && (
        <>
          <HelpCard help="operations.abuse-totals" id={settingAnchorId('operations-abuse')} className={`mb-6 ${SETTING_SECTION_CLASS}`} aria-labelledby="abuse-totals-title" data-testid="abuse-totals">
            <h2 id="abuse-totals-title" className="text-xl font-semibold text-fg mb-3">{t('abusePage.totals')}</h2>
            <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              {ABUSE_KINDS.map((kind) => (
                <HelpCard as="div" dl help="operations.abuse-total" key={kind} className={`${cardClass} !p-4`} data-testid={`abuse-total-${kind}`}>
                  <dt className="text-sm text-fg-muted">{kindLabel(kind)}</dt>
                  <dd className="text-2xl font-semibold text-fg tabular-nums">{number(summary!.totals[kind] ?? 0)}</dd>
                </HelpCard>
              ))}
            </dl>
          </HelpCard>

          <section aria-labelledby="abuse-endpoints-title" data-testid="abuse-endpoints">
            <h2 id="abuse-endpoints-title" className="text-xl font-semibold text-fg mb-3">{t('abusePage.byEndpoint')}</h2>
            {summary.rows.length === 0 ? (
              <p className="text-fg-muted" data-testid="abuse-empty">{t('abusePage.empty')}</p>
            ) : (
              <div className="relative overflow-x-auto">
                <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
                  <thead {...stackTable.rowgroup}>
                    <tr {...stackTable.row} className="text-start text-fg-muted border-b border-border">
                      <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('abusePage.endpoint')}</th>
                      <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('abusePage.app')}</th>
                      <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('abusePage.kind')}</th>
                      <th {...stackTable.columnheader} scope="col" className="py-2 text-end">{t('abusePage.count')}</th>
                    </tr>
                  </thead>
                  <tbody {...stackTable.rowgroup}>
                    {summary.rows.map((r) => (
                      <tr {...stackTable.row} key={`${r.app}|${r.endpoint}|${r.kind}`} className="border-b border-border" data-testid="abuse-row">
                        <td {...stackTable.cell(t('abusePage.endpoint'))} className="py-2 pe-4 font-mono"><TruncatedName name={r.endpoint} /></td>
                        <td {...stackTable.cell(t('abusePage.app'))} className="py-2 pe-4"><CellValue value={r.app} /></td>
                        <td {...stackTable.cell(t('abusePage.kind'))} className="py-2 pe-4"><CellValue value={kindLabel(r.kind)} /></td>
                        <td {...stackTable.cell(t('abusePage.count'))} className="py-2 text-end tabular-nums"><CellValue value={number(r.count)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-xs text-fg-muted mt-3">{fillNodes(t('abusePage.generatedAt'), { time: <LocalTime value={summary.generatedAt} withTime /> })}</p>
          </section>
        </>
      )}
      <RelatedSettings settingId="operations-abuse" className="mt-6 rounded-lg border border-border bg-surface p-4" />
    </div>
  );
}
