import { notFound } from 'next/navigation';
import Link from '@/components/AppLink';
import { getOpsSeries, listOpsResources } from '@/lib/api/ops';
import { OPS_KINDS, OPS_RANGES, type OpsEnv, type OpsKind, type OpsRange, type OpsResource } from '@/lib/api/ops-types';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { getCostDatabases } from '@/lib/api/costs';
import type { CostDatabases } from '@/lib/api/costs-types';
import { AdminApiError } from '@/lib/api/errors';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { DatabasesSection } from '../DatabasesSection';
import { DatabaseSettings } from '../DatabaseSettings';
import { ErrorAlert, cardClass } from '@/components/ui';
import { TimeSeriesChart } from '@/components/charts/TimeSeriesChart';
import { TAB_CHARTS, fillSeries, opsFormats, parseEnv, parseRange } from '../model';
import { ENV_ORDER, EnvNav, ResourcesTable, loadError, pillClass } from '../parts';
import { HelpCard } from '@/components/help/HelpCard';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ kind: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Operations › one kind of resource (Workers, Databases, Storage, Queues, KV, Durable Objects): its charts over the
 * range and its resources with today's figure and the week. A chart that fails says so in its own card. Databases
 * also holds each D1 database's size against Cloudflare's limits and (super admins) the warning levels, once on the
 * Costs page; that read is its own, so its failure leaves the charts in place.
 */
export default async function OperationsKindPage({ params, searchParams }: PageProps) {
  const { kind: raw } = await params;
  if (!(OPS_KINDS as readonly string[]).includes(raw)) notFound();
  const kind = raw as OpsKind;
  if (!(await requireTab('/operations', kind))) return null;
  const query = await searchParams;
  const env = parseEnv(query.env);
  const range = parseRange(query.range);
  const { t, locale } = await getI18n();
  const f = opsFormats(locale);
  const specs = TAB_CHARTS[kind];
  const databasesRead: Promise<CostDatabases | null | undefined> = kind === 'd1'
    ? getCostDatabases().catch((e): null => {
        logger.error('[operations] Failed to load the databases', { error: e instanceof Error ? e.message : String(e), status: e instanceof AdminApiError ? e.status : undefined });
        return null;
      })
    : Promise.resolve(undefined);
  const [[resourcesResult, ...seriesResults], databases] = await Promise.all([
    Promise.allSettled([listOpsResources(env, kind), ...specs.map((s) => getOpsSeries(env, kind, s.metric, range))]),
    databasesRead,
  ]);
  const resources = resourcesResult.status === 'fulfilled' ? (resourcesResult.value as OpsResource[]) : null;
  const now = new Date();
  const href = (next: Partial<{ env: OpsEnv; range: OpsRange }>) => `?${new URLSearchParams({ env, range, ...next })}`;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <EnvNav envs={ENV_ORDER} env={env} href={href} t={t} />
        <nav aria-label={t('operations.rangeLabel')} data-testid="ops-range">
          <ul className="flex flex-wrap gap-1">
            {OPS_RANGES.map((r) => (
              <li key={r}>
                <Link href={href({ range: r })} aria-current={r === range ? 'page' : undefined} className={pillClass(r === range)}>{t(`operations.ranges.${r}`)}</Link>
              </li>
            ))}
          </ul>
        </nav>
      </div>

      {/* Databases: capacity first, it is what needs a decision */}
      {databases !== undefined && (
        <div className="mb-6">
          {databases ? (
            <DatabasesSection data={databases} t={t} f={f} settings={databases.canManage ? <DatabaseSettings data={databases} /> : null} />
          ) : (
            <SectionLoadError testId="ops-databases-error" message={t('costs.databases.loadFailed')} retry={t('common.retry')} />
          )}
        </div>
      )}

      <section className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2" aria-label={t(`operations.tabs.${kind}`)} data-testid="ops-charts">
        {specs.map((spec, i) => {
          const result = seriesResults[i];
          const title = t(`operations.charts.${spec.label}`);
          if (result.status === 'rejected') {
            return <HelpCard as="div" help="operations.metric-chart" key={spec.metric} className={cardClass}><ErrorAlert testId={`ops-chart-${spec.metric}-error`}>{loadError(result.reason, t)}</ErrorAlert></HelpCard>;
          }
          const series = result.value as Awaited<ReturnType<typeof getOpsSeries>>;
          const points = fillSeries(series, range, now);
          return (
            <HelpCard as="div" help="operations.metric-chart" key={spec.metric} className={cardClass}>
              <TimeSeriesChart
                help="operations.metric-chart"
                title={title}
                points={points}
                locale={locale}
                format={f[spec.format]}
                timeLabel={series.granularity === 'hour' ? f.hour : f.day}
                integer={spec.format === 'count'}
                labels={{ chart: title, table: t('operations.charts.table'), time: t('operations.charts.time'), value: title, empty: t('operations.charts.empty'), noValue: t('operations.charts.noValue') }}
                testId={`ops-chart-${spec.metric}`}
              />
            </HelpCard>
          );
        })}
      </section>

      <HelpCard help="operations.resources" className={cardClass} aria-labelledby="ops-resources-title">
        <h2 id="ops-resources-title" className="text-lg font-semibold text-fg mb-3">{t('operations.resources.title')}</h2>
        {resources ? <ResourcesTable kind={kind} resources={resources} t={t} f={f} /> : <ErrorAlert testId="ops-resources-error">{loadError(resourcesResult.status === 'rejected' ? resourcesResult.reason : null, t)}</ErrorAlert>}
      </HelpCard>
    </div>
  );
}
