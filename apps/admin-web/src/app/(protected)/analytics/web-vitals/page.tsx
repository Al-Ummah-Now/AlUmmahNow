import {
  getVitalsSummary,
  formatVital,
  VITALS_DAYS,
  VITALS_DEVICES,
  VITALS_ENVS,
  VITALS_KINDS,
  VITALS_LOCALES,
  VITALS_METRICS,
  type VitalsEnv,
  type VitalsLocale,
  type VitalsMetric,
  type VitalsRating,
  type VitalsSummary,
  type VitalsValue,
} from '@/lib/api/vitals';
import { requireTab } from '@/lib/area-access';
import { ANALYTICS_CODES, analyticsLoadProblem, type AnalyticsLoadProblem } from '@/lib/api/analytics-state';
import { PanelState } from '@/components/PanelState';
import { getI18n } from '@/i18n/server';
import { type MessageKey, type Translator } from '@/i18n/translate';
import { cardClass, fieldClass, secondaryButtonClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { Select } from '@/components/select/Select';

import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { Sep } from '@/components/Sep';
import { stackTable } from '@/components/stack-table';
import { HelpCard } from '@/components/help/HelpCard';
import { Tip } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { CellValue } from '@/components/list/Cell';

const METRIC_HELP: Record<VitalsMetric, HelpId> = { LCP: 'web-vitals.lcp', CLS: 'web-vitals.cls', INP: 'web-vitals.inp' };
export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/** The "good" limit per metric (web.dev, at p75), shown under each headline number */
const GOOD_LIMIT: Record<VitalsMetric, number> = { LCP: 2500, CLS: 0.1, INP: 200 };

const RATING_CLASS: Record<VitalsRating, string> = {
  good: 'bg-chip-resolved-bg text-chip-resolved-fg',
  needs_improvement: 'bg-chip-pending-bg text-chip-pending-fg',
  poor: 'bg-danger-bg text-danger-fg',
};

/** A rating tag; its tooltip's detail says how many loads were sampled. */
function RatingChip({ rating, samples, t }: { rating: VitalsRating; samples: number; t: Translator }) {
  return (
    <Tip help="web-vitals.rating" detail={t('vitalsPage.loads', { count: samples })} className={`px-2 py-0.5 text-xs rounded font-medium whitespace-nowrap ${RATING_CLASS[rating]}`} data-testid="vitals-rating" data-rating={rating}>
      {t(`vitalsPage.ratings.${rating}` as MessageKey)}
    </Tip>
  );
}

/** One p75 in a table cell: the value, its rating, and a mark when the sample is small */
function Cell({ metric, value, t, locale }: { metric: VitalsMetric; value?: VitalsValue; t: Translator; locale: string }) {
  if (!value) return <span className="text-fg-muted">{t('vitalsPage.noValue')}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="tabular-nums" dir="ltr">{formatVital(metric, value.p75, locale)}</span>
      <RatingChip rating={value.rating} samples={value.samples} t={t} />
      {value.few && (
        <Tip help="web-vitals.few" icon className="text-fg-muted" aria-label={t('vitalsPage.few')} data-testid="vitals-few">*</Tip>
      )}
    </span>
  );
}

/**
 * Web vitals (docs/operations/rum.md, wiki AUN-SEO phase 4): field LCP, CLS and INP of the videos
 * site at p75, from the sampled, cookieless beacons apps/web writes to Analytics Engine. Whole site,
 * then per page kind × device. Aggregates only, cached 5 minutes by admin-api. Admins (ops:read).
 */
export default async function WebVitalsPage({ searchParams }: PageProps) {
  if (!(await requireTab('/analytics', 'web-vitals'))) return null;
  const { t, locale } = await getI18n();

  const params = await searchParams;
  const pick = <T extends string | number>(raw: unknown, list: readonly T[], fallback: T): T =>
    (list as readonly unknown[]).find((v) => String(v) === raw) as T | undefined ?? fallback;
  const env = pick<VitalsEnv>(params.env, VITALS_ENVS, 'production');
  const days = pick<number>(params.days, VITALS_DAYS, 7);
  const siteLocale = pick<VitalsLocale>(params.locale, VITALS_LOCALES, 'all');

  let summary: VitalsSummary | null = null;
  let problem: AnalyticsLoadProblem | null = null;
  try {
    summary = await getVitalsSummary(env, days, siteLocale);
  } catch (error) {
    problem = analyticsLoadProblem(error);
    // admin-api already logged a refused read and flagged it on the Errors page; only the unexpected is an error here
    const log = problem.kind === 'failed' ? logger.error : logger.warn;
    log('[vitals] Failed to load the web vitals', { kind: problem.kind, error: error instanceof Error ? error.message : String(error) });
  }
  const href = (over: Partial<{ env: VitalsEnv; days: number; locale: VitalsLocale }> = {}) =>
    `/analytics/web-vitals?${new URLSearchParams({ env: over.env ?? env, days: String(over.days ?? days), locale: over.locale ?? siteLocale })}`;
  const empty = !!summary && summary.rows.length === 0 && VITALS_METRICS.every((m) => !summary!.overall[m]);
  const label = (group: 'kinds' | 'devices', value: string, known: readonly string[]) =>
    known.includes(value) ? t(`vitalsPage.${group}.${value}` as MessageKey) : value;

  return (
    <div>
      <div className="mb-6 max-w-3xl">
        <h2 className="text-xl font-semibold text-fg">{t('vitalsPage.title')}</h2>
        <p className="text-fg-muted text-sm mt-1">{t('vitalsPage.subtitle')}</p>
      </div>

      <form method="get" className="mb-6 flex flex-wrap items-end gap-3" data-testid="vitals-filters">
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('vitalsPage.environment')}
          <Select name="env" defaultValue={env} className={fieldClass} data-testid="vitals-env">
            {VITALS_ENVS.map((e) => (
              <option key={e} value={e}>{t(`analyticsPanel.envs.${e}` as MessageKey)}</option>
            ))}
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('vitalsPage.window')}
          <Select name="days" defaultValue={String(days)} className={fieldClass} data-testid="vitals-days">
            {VITALS_DAYS.map((d) => (
              <option key={d} value={d}>{t(`vitalsPage.days${d}` as MessageKey)}</option>
            ))}
          </Select>
        </label>
        <label className="flex flex-col gap-1 text-sm text-fg">
          {t('vitalsPage.language')}
          <Select name="locale" defaultValue={siteLocale} className={fieldClass} data-testid="vitals-locale">
            {VITALS_LOCALES.map((l) => (
              <option key={l} value={l}>{t(`vitalsPage.locales.${l}` as MessageKey)}</option>
            ))}
          </Select>
        </label>
        <button type="submit" className={secondaryButtonClass}>{t('vitalsPage.show')}</button>
      </form>

      {problem?.kind === 'not_configured' && (
        <PanelState tone="setup" testId="vitals-not-configured" title={t('vitalsPage.notConfiguredTitle')} body={t('vitalsPage.notConfigured')} codes={ANALYTICS_CODES} action={{ label: t('analyticsPanel.retry'), href: href() }} />
      )}
      {problem?.kind === 'unavailable' && (
        <PanelState
          tone="problem"
          testId="vitals-unavailable"
          reason={problem.reason}
          title={t('vitalsPage.unavailableTitle')}
          body={t(`analyticsPanel.reasons.${problem.reason}` as MessageKey)}
          codes={ANALYTICS_CODES}
          note={problem.ref ? t('analyticsPanel.flagged') : undefined}
          action={{ label: t('analyticsPanel.retry'), href: href() }}
          reference={problem.ref ? { label: t('analyticsPanel.reference'), ref: problem.ref, linkLabel: t('analyticsPanel.openErrors') } : undefined}
        />
      )}
      {problem?.kind === 'failed' && (
        <PanelState tone="problem" testId="vitals-load-error" title={t('vitalsPage.unavailableTitle')} body={t('vitalsPage.loadFailed')} action={{ label: t('analyticsPanel.retry'), href: href() }} />
      )}
      {summary && empty && (
        <PanelState
          tone="empty"
          testId="vitals-empty-state"
          title={t(`vitalsPage.emptyTitle${days}` as MessageKey)}
          body={t('vitalsPage.emptyBody')}
          note={env !== 'production' ? t('vitalsPage.emptyNonProduction') : undefined}
          action={
            env !== 'production'
              ? { label: t('vitalsPage.emptyProduction'), href: href({ env: 'production' }) }
              : days < 28
                ? { label: t('vitalsPage.emptyLonger'), href: href({ days: 28 }) }
                : siteLocale !== 'all'
                  ? { label: t('vitalsPage.emptyAllLanguages'), href: href({ locale: 'all' }) }
                  : undefined
          }
        />
      )}
      {summary && !empty && (
        <>
          <section className="mb-6" aria-labelledby="vitals-overall-title" data-testid="vitals-overall">
            <h2 id="vitals-overall-title" className="text-xl font-semibold text-fg mb-3">{t('vitalsPage.overall')}</h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {VITALS_METRICS.map((metric) => {
                const v = summary!.overall[metric];
                return (
                  <HelpCard as="div" key={metric} help={METRIC_HELP[metric]} className={`${cardClass} !p-4`} data-testid={`vitals-overall-${metric}`}>
                    <dl className="flex flex-col gap-1">
                    <dt className="text-sm text-fg">
                      <span className="font-medium">{t(`vitalsPage.metrics.${metric}` as MessageKey)}</span>
                      <span className="block text-fg-muted">{t(`vitalsPage.metricHints.${metric}` as MessageKey)}</span>
                    </dt>
                    <dd className="flex flex-wrap items-center gap-2">
                      {v ? (
                        <>
                          <span className="text-2xl font-semibold text-fg tabular-nums" dir="ltr">{formatVital(metric, v.p75, locale)}</span>
                          <RatingChip rating={v.rating} samples={v.samples} t={t} />
                        </>
                      ) : (
                        <span className="text-2xl font-semibold text-fg-muted">{t('vitalsPage.noValue')}</span>
                      )}
                    </dd>
                    <dd className="text-xs text-fg-muted">
                      {t('vitalsPage.target', { value: formatVital(metric, GOOD_LIMIT[metric], locale) })}
                      {v && <><Sep />{t('vitalsPage.loads', { count: v.samples })}</>}
                      {v?.few && <><Sep />{t('vitalsPage.few')}</>}
                    </dd>
                    </dl>
                  </HelpCard>
                );
              })}
            </div>
          </section>

          <section aria-labelledby="vitals-pages-title" data-testid="vitals-pages">
            <h2 id="vitals-pages-title" className="text-xl font-semibold text-fg mb-1">{t('vitalsPage.byPage')}</h2>
            <p className="text-sm text-fg-muted mb-3 max-w-3xl">{t('vitalsPage.help')}</p>
            {summary.rows.length === 0 ? (
              <p className="text-fg-muted" data-testid="vitals-empty">{t('vitalsPage.empty')}</p>
            ) : (
              <div className="relative overflow-x-auto">
                <table {...stackTable.table} className={`w-full text-sm ${stackTable.className}`}>
                  <thead {...stackTable.rowgroup}>
                    <tr {...stackTable.row} className="text-start text-fg-muted border-b border-border">
                      <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('vitalsPage.page')}</th>
                      <th {...stackTable.columnheader} scope="col" className="py-2 pe-4 text-start">{t('vitalsPage.device')}</th>
                      {VITALS_METRICS.map((m) => (
                        <th {...stackTable.columnheader} key={m} scope="col" className="py-2 pe-4 text-start">
                          <Tip help={METRIC_HELP[m]}>{m}</Tip>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody {...stackTable.rowgroup}>
                    {summary.rows.map((r) => (
                      <tr {...stackTable.row} key={`${r.kind}|${r.device}`} className="border-b border-border" data-testid="vitals-row" data-kind={r.kind} data-device={r.device}>
                        <th {...stackTable.rowheader} scope="row" className="py-2 pe-4 text-start font-normal">{label('kinds', r.kind, VITALS_KINDS)}</th>
                        <td {...stackTable.cell(t('vitalsPage.device'))} className="py-2 pe-4"><CellValue value={label('devices', r.device, VITALS_DEVICES)} /></td>
                        {VITALS_METRICS.map((m) => (
                          <td {...stackTable.cell(m)} key={m} className="py-2 pe-4">
                            <Cell metric={m} value={r.metrics[m]} t={t} locale={locale} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="text-xs text-fg-muted mt-2">* {t('vitalsPage.few')}</p>
              </div>
            )}
            <p className="text-xs text-fg-muted mt-3">{fillNodes(t('vitalsPage.generatedAt'), { time: <LocalTime value={summary.generatedAt} withTime /> })}</p>
          </section>
        </>
      )}
    </div>
  );
}
