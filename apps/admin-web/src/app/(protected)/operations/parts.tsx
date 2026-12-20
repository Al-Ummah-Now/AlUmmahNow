/**
 * The parts the Operations tabs share: the environment switch, the figures' tiles and the resources table.
 */
import Link from '@/components/AppLink';
import { TruncatedName } from '@/components/TruncatedName';
import { AdminApiError } from '@/lib/api/errors';
import type { OpsEnv, OpsKind, OpsOverview, OpsResource } from '@/lib/api/ops-types';
import type { Translator } from '@/i18n/translate';
import { TAB_CHARTS, worstBacklog, type OpsFormats } from './model';
import { HelpCard } from '@/components/help/HelpCard';
import { ChartTips } from '@/components/help/Tip';
import type { HelpId } from '@/lib/help/ids';
import { CellValue } from '@/components/list/Cell';

export const ENV_ORDER: OpsEnv[] = ['production', 'stage', 'qa'];
export function pillClass(active: boolean) {
  return `block whitespace-nowrap rounded px-3 py-2 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
    active ? 'bg-accent text-on-accent font-medium' : 'border border-border text-fg hover:bg-surface-hover'
  }`;
}

function Tile({ help, label, value, sub, testId }: { help: HelpId; label: string; value: string; sub?: string; testId: string }) {
  return (
    <HelpCard as="div" dl help={help} className="rounded border border-border bg-surface-2 p-4">
      <dt className="text-sm text-fg-muted">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold text-fg tabular-nums" data-testid={testId}>{value}</dd>
      {sub && <dd className="mt-1 text-xs text-fg-muted tabular-nums">{sub}</dd>}
    </HelpCard>
  );
}

export function Tiles({ o, t, f }: { o: OpsOverview; t: Translator; f: OpsFormats }) {
  // Same precision now and before, so 0.60% and 0.63% compare at a glance
  const pct = (v: number | null) => (v === null ? t('operations.tiles.none') : f.rate(v));
  // An empty backlog is nothing, wherever it is: no queue name next to a zero
  const worst = worstBacklog(o.queues.worst);
  return (
    <dl className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="ops-tiles">
      <Tile help="operations.requests" label={t('operations.tiles.requests')} value={f.count(o.workers.requests)} sub={t('operations.tiles.before', { value: f.count(o.workers.requestsBefore) })} testId="ops-tile-requests" />
      <Tile help="operations.error-rate" label={t('operations.tiles.errorRate')} value={pct(o.workers.errorRate)} sub={t('operations.tiles.before', { value: pct(o.workers.errorRateBefore) })} testId="ops-tile-error-rate" />
      <Tile help="operations.cpu" label={t('operations.tiles.cpuP99')} value={o.workers.cpuP99 === null ? t('operations.tiles.none') : f.us(o.workers.cpuP99)} testId="ops-tile-cpu" />
      <Tile help="operations.d1-latency" label={t('operations.tiles.d1Latency')} value={o.d1.latencyP99 === null ? t('operations.tiles.none') : f.ms(o.d1.latencyP99)} testId="ops-tile-d1" />
      <Tile help="operations.worst-queue" label={t('operations.tiles.worstQueue')} value={worst ? f.count(worst.backlog) : t('operations.tiles.none')} sub={worst?.name} testId="ops-tile-queue" />
      <Tile help="operations.dlq" label={t('operations.tiles.dlq')} value={f.count(o.queues.dlqMessages)} testId="ops-tile-dlq" />
    </dl>
  );
}

export function ResourcesTable({ kind, resources, t, f }: { kind: OpsKind; resources: OpsResource[]; t: Translator; f: OpsFormats }) {
  const spec = TAB_CHARTS[kind][0];
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? '—' : f[spec.format](v));
  if (resources.length === 0) return <p className="text-fg-muted" data-testid="ops-resources-empty">{t('operations.resources.empty')}</p>;
  const metricLabel = t('operations.resources.metricToday', { metric: t(`operations.charts.${spec.label}`) });
  const spark = (r: OpsResource) => {
    const max = Math.max(0, ...r.spark.values.map((v) => v ?? 0));
    return (
      <ChartTips as="span" help="operations.spark" className="inline-flex h-6 items-end gap-0.5">
        {r.spark.values.map((v, i) => {
          const tip = `${f.day(r.spark.days[i])}: ${fmt(v)}`;
          return <span key={r.spark.days[i]} role="img" aria-label={tip} data-tip={tip} tabIndex={i === 0 ? 0 : -1} className="w-1.5 bg-accent" style={{ height: `${max > 0 && v ? Math.max(8, (v / max) * 100) : 4}%`, opacity: v ? 1 : 0.3 }} />;
        })}
      </ChartTips>
    );
  };
  return (
    <>
    {/* Phones: one row per resource, the name on its own full-width line (never broken at its hyphens),
        today's figure and the week under it (AUDIT-2 round 15: three columns left the name ~120px) */}
    <ul className="divide-y divide-border text-sm sm:hidden" data-testid="ops-resources-cards">
      {resources.map((r) => (
        <li key={r.id} className="py-2.5" data-testid="ops-resource-card">
          <span className="block font-medium text-fg"><TruncatedName name={r.name} testId="ops-resource-card-name" /></span>
          {/* Two rows: both labels on one line, then the value and the week, bottom-aligned (AUDIT-2 round 16) */}
          <div className="mt-1 grid grid-cols-[1fr_auto] items-end gap-x-3">
            <span className="text-xs text-fg-muted">{metricLabel}</span>
            <span className="text-end text-xs text-fg-muted">{t('operations.resources.last7')}</span>
            <span className="tabular-nums leading-6 text-fg">{fmt(r.metrics[spec.metric])}</span>
            <span className="flex justify-end">{spark(r)}</span>
          </div>
        </li>
      ))}
    </ul>
    <div className="relative hidden overflow-x-auto sm:block">
      <table className="w-full text-sm" data-testid="ops-resources">
        <caption className="sr-only">{t('operations.resources.title')}</caption>
        <thead>
          <tr className="text-fg-muted">
            <th scope="col" className="p-2 text-start font-medium">{t('operations.resources.name')}</th>
            <th scope="col" className="p-2 text-end font-medium whitespace-nowrap">{metricLabel}</th>
            <th scope="col" className="p-2 text-end font-medium whitespace-nowrap">{t('operations.resources.last7')}</th>
          </tr>
        </thead>
        <tbody>
          {resources.map((r) => {
            return (
              <tr key={r.id} className="border-t border-border" data-testid="ops-resource-row">
                {/* The name takes every spare pixel of the row (w-full max-w-0), on one line: never broken at its
                    hyphens; a name that still does not fit ends in an ellipsis, full on hover or tap (AUDIT-2 round 15).
                    The cell follows the page (an Arabic name column starts on the right). */}
                <th scope="row" className="w-full max-w-0 p-2 text-start font-normal text-fg">
                  <CellValue value={r.name} kind="key" className="aun-cell-line" testId="ops-resource-name" />
                </th>
                <td className="whitespace-nowrap p-2 text-end tabular-nums"><CellValue value={fmt(r.metrics[spec.metric])} /></td>
                <td className="whitespace-nowrap p-2 text-end">{spark(r)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </>
  );
}

export function loadError(error: unknown, t: Translator): string {
  if (error instanceof AdminApiError && error.status === 503) {
    return error.code === 'not_configured' ? t('operations.notConfigured') : t('operations.notReady');
  }
  return t('operations.loadFailed');
}

/** The environment switch: every figure on the tab follows it; the other choices (the range) are kept */
export function EnvNav({ envs, env, href, t }: { envs: OpsEnv[]; env: OpsEnv; href: (next: { env: OpsEnv }) => string; t: Translator }) {
  return (
    <nav aria-label={t('operations.envLabel')} data-testid="ops-env">
      <ul className="flex flex-wrap gap-1">
        {envs.map((e) => (
          <li key={e}>
            <Link href={href({ env: e })} aria-current={e === env ? 'page' : undefined} className={pillClass(e === env)}>{t(`operations.envs.${e}`)}</Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
