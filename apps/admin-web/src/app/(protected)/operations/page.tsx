import { redirect } from 'next/navigation';
import Link from '@/components/AppLink';
import { getOpsOverview } from '@/lib/api/ops';
import { OPS_KINDS, type OpsEnv, type OpsOverview } from '@/lib/api/ops-types';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, cardClass, linkClass } from '@/components/ui';
import { logger } from '@/lib/logger';
import { Sep } from '@/components/Sep';
import { getCostDatabases } from '@/lib/api/costs';
import type { CostDatabases } from '@/lib/api/costs-types';
import { DatabaseCapacityGauge } from '@/components/capacity/DatabaseCapacityGauge';
import { LocalTime } from '@/components/LocalTime';
import { fillNodes } from '@/components/audit/fill';
import { opsFormats, parseEnv, parseRange } from './model';
import { ENV_ORDER, EnvNav, Tiles, loadError } from './parts';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Operations › Overview: the data's age, database capacity, the month's spend pointer (to Costs), the figures
 * against the period before and the open alerts. Everything follows the environment switch.
 */
export default async function OperationsOverviewPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const env = parseEnv(params.env);
  // An old link to a kind (?tab=d1, when the kinds were tabs of one page) opens that kind's own tab
  const tab = one(params.tab);
  if (tab && (OPS_KINDS as readonly string[]).includes(tab)) {
    redirect(`/operations/${tab}?${new URLSearchParams({ env, range: parseRange(params.range) })}`);
  }
  const { t, locale } = await getI18n();
  const f = opsFormats(locale);
  const [databasesResult, overviewResult] = await Promise.allSettled([getCostDatabases(), getOpsOverview(env)]);
  if (overviewResult.status === 'rejected') {
    logger.error('[operations] Failed to load the overview', { env, error: overviewResult.reason instanceof Error ? overviewResult.reason.message : String(overviewResult.reason) });
  }
  const overview = overviewResult.status === 'fulfilled' ? (overviewResult.value as OpsOverview) : null;
  // The capacity row is optional: its failure (say, before cost-monitor migration 0004) hides it
  const databases = databasesResult.status === 'fulfilled' ? (databasesResult.value as CostDatabases) : null;
  const range = one(params.range);
  const href = (next: { env: OpsEnv }) => `?${new URLSearchParams({ env: next.env, ...(range ? { range: parseRange(range) } : {}) })}`;
  const envs = overview ? ENV_ORDER.filter((e) => overview.envs.includes(e) || e === env) : ENV_ORDER;

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          {overview?.dataAsOf && (
            <p className={`text-sm ${overview.stale ? 'text-warning-fg' : 'text-fg-muted'}`} data-testid="ops-data-age" data-stale={overview.stale ? 'true' : 'false'}>
              {overview.stale ? t('operations.stale') : fillNodes(t('operations.dataAsOf'), { time: <LocalTime value={overview.dataAsOf} withTime /> })}
            </p>
          )}
        </div>
        <EnvNav envs={envs} env={env} href={href} t={t} />
      </div>

      <DatabaseCapacityGauge data={databases} t={t} f={f} testId="ops-capacity" />

      {!overview ? (
        <div className="mb-6"><ErrorAlert testId="ops-overview-error">{loadError(overviewResult.status === 'rejected' ? overviewResult.reason : null, t)}</ErrorAlert></div>
      ) : (
        <>
          {overview.cost.spendMtd !== null && overview.cost.spendMtd !== undefined && (
            // Page text on the street (not a sibling of the title block): its own plate
            <p className="street-plate mb-4 text-sm text-fg-muted" data-testid="ops-spend-link">
              {t('operations.spendLine', { value: f.usd(overview.cost.spendMtd) })}{' '}
              <Link href="/costs" className={linkClass}>{t('operations.spendLink')}</Link>
            </p>
          )}
          <Tiles o={overview} t={t} f={f} />
          <section className={`${cardClass} mb-6`} aria-labelledby="ops-alerts-title" data-testid="ops-alerts">
            <h2 id="ops-alerts-title" className="text-lg font-semibold text-fg mb-2">{t('operations.alerts.title')}</h2>
            {overview.alerts.length === 0 ? (
              <p className="text-fg-muted" data-testid="ops-alerts-empty">{t('operations.alerts.empty')}</p>
            ) : (
              <>
                <ul className="mb-2 space-y-1">
                  {overview.alerts.map((a) => (
                    <li key={a.key} className="text-fg" data-testid="ops-alert">
                      {/* Each separator stays with what follows it: "• Since …" never leaves the "•" at a line end
                          (the Arabic comma, «، », already sits with the item before it) */}
                      <span className="font-medium">{a.resource_id.slice(a.resource_id.indexOf(':') + 1)}</span>
                      {locale === 'ar' ? <Sep locale="ar" /> : ' '}
                      <span className="whitespace-nowrap">{locale === 'ar' ? null : '• '}{a.rule_id}</span>
                      {locale === 'ar' ? <Sep locale="ar" /> : ' '}
                      <span className="text-fg-muted">{locale === 'ar' ? null : '• '}{fillNodes(t('operations.alerts.opened'), { time: <LocalTime value={a.opened_at} withTime className="whitespace-nowrap" /> })}</span>
                    </li>
                  ))}
                </ul>
                <Link href="/errors" className={linkClass}>{t('operations.alerts.errorsLink')}</Link>
              </>
            )}
          </section>
        </>
      )}

      <section className={cardClass} aria-labelledby="ops-product-title" data-testid="ops-product">
        <h2 id="ops-product-title" className="text-lg font-semibold text-fg mb-1">{t('operations.product.title')}</h2>
        <p className="text-fg-muted mb-2">{t('operations.product.body')}</p>
        <Link href="/delivery" className={linkClass}>{t('operations.product.delivery')}</Link>
      </section>
    </div>
  );
}
