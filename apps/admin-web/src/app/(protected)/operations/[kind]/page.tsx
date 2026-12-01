import { notFound } from 'next/navigation';
import Link from '@/components/AppLink';
import { getOpsSeries, listOpsResources } from '@/lib/api/ops';
import { OPS_KINDS, OPS_RANGES, type OpsEnv, type OpsKind, type OpsRange, type OpsResource } from '@/lib/api/ops-types';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, cardClass } from '@/components/ui';
import { TimeSeriesChart } from '@/components/charts/TimeSeriesChart';
import { TAB_CHARTS, fillSeries, opsFormats, parseEnv, parseRange } from '../model';
import { ENV_ORDER, EnvNav, ResourcesTable, loadError, pillClass } from '../parts';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ kind: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Operations › one kind of resource (Workers, Databases, Storage, Queues, KV, Durable Objects): its charts over the
 * range and its resources with today's figure and the week. A chart that fails says so in its own card.
 */
export default async function OperationsKindPage({ params, searchParams }: PageProps) {
  const { kind: raw } = await params;
  if (!(OPS_KINDS as readonly string[]).includes(raw)) notFound();
  const kind = raw as OpsKind;
  const query = await searchParams;
  const env = parseEnv(query.env);
  const range = parseRange(query.range);
  const { t, locale } = await getI18n();
  const f = opsFormats(locale);
  const specs = TAB_CHARTS[kind];
  const [resourcesResult, ...seriesResults] = await Promise.allSettled([listOpsResources(env, kind), ...specs.map((s) => getOpsSeries(env, kind, s.metric, range))]);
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

      <section className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2" aria-label={t(`operations.tabs.${kind}`)} data-testid="ops-charts">
        {specs.map((spec, i) => {
          const result = seriesResults[i];
          const title = t(`operations.charts.${spec.label}`);
          if (result.status === 'rejected') {
            return <div key={spec.metric} className={cardClass}><ErrorAlert testId={`ops-chart-${spec.metric}-error`}>{loadError(result.reason, t)}</ErrorAlert></div>;
          }
          const series = result.value as Awaited<ReturnType<typeof getOpsSeries>>;
          const points = fillSeries(series, range, now);
          return (
            <div key={spec.metric} className={cardClass}>
              <TimeSeriesChart
                title={title}
                points={points}
                locale={locale}
                format={f[spec.format]}
                timeLabel={series.granularity === 'hour' ? f.hour : f.day}
                integer={spec.format === 'count'}
                labels={{ chart: title, table: t('operations.charts.table'), time: t('operations.charts.time'), value: title, empty: t('operations.charts.empty'), noValue: t('operations.charts.noValue') }}
                testId={`ops-chart-${spec.metric}`}
              />
            </div>
          );
        })}
      </section>

      <section className={cardClass} aria-labelledby="ops-resources-title">
        <h2 id="ops-resources-title" className="text-lg font-semibold text-fg mb-3">{t('operations.resources.title')}</h2>
        {resources ? <ResourcesTable kind={kind} resources={resources} t={t} f={f} /> : <ErrorAlert testId="ops-resources-error">{loadError(resourcesResult.status === 'rejected' ? resourcesResult.reason : null, t)}</ErrorAlert>}
      </section>
    </div>
  );
}
