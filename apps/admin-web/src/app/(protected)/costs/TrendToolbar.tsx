/**
 * Costs › Trend and drivers' toolbar (owner, 2026-12-06, "similar to azure cost views"): the
 * environment filter for the whole tab (All, Production, Stage, QA, as Operations' EnvNav), the
 * view beside it (By resource, By type, By environment), and the scope strip with the filtered
 * figures. Each is a link, so the filter and the view live in the URL and work without JavaScript.
 */
import Link from '@/components/AppLink';
import type { Translator } from '@/i18n/translate';
import type { CostsDashboard } from '@/lib/api/costs-types';
import { pillClass } from '../operations/parts';
import type { OpsFormats } from '../operations/model';
import { scopeSummary, trendHref, TREND_ENVS, viewsFor, type TrendEnv, type TrendView } from './trendViews';
import { HelpCard } from '@/components/help/HelpCard';

function PillNav<K extends string>({ label, items, active, href, text, testId }: { label: string; items: readonly K[]; active: K; href: (k: K) => string; text: (k: K) => string; testId: string }) {
  return (
    <nav aria-label={label} data-testid={testId}>
      <ul className="flex flex-wrap gap-1">
        {items.map((k) => (
          <li key={k}>
            <Link href={href(k)} aria-current={k === active ? 'page' : undefined} className={pillClass(k === active)} data-testid={`${testId}-${k}`}>
              {text(k)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function TrendToolbar({ d, t, f, env, view }: { d: CostsDashboard; t: Translator; f: OpsFormats; env: TrendEnv; view: TrendView }) {
  const s = scopeSummary(d, env);
  const tiles = [
    { key: 'mtd', label: t('costs.trendViews.mtd'), value: f.usd(s.mtd) },
    { key: 'resources', label: t('costs.trendViews.resources'), value: f.count(s.resources) },
    { key: 'idle', label: t('costs.trendViews.idle'), value: t('costs.drivers.perMonth', { value: f.usd(s.idle) }) },
    { key: 'jumps', label: t('costs.trendViews.jumps'), value: f.count(s.jumps), tone: s.jumps > 0 ? 'text-danger-fg' : 'text-fg' },
  ];
  return (
    <HelpCard help="costs.trend-views" className="cost-panel p-4 sm:p-5" aria-label={t('costs.trendViews.label')} data-testid="costs-trend-toolbar" data-env={env} data-view={view}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm text-fg-muted" aria-hidden="true">{t('costs.trendViews.envLabel')}</span>
          {/* Switching the environment keeps the view (By environment on one environment reads as By type) */}
          <PillNav label={t('costs.trendViews.envLabel')} items={TREND_ENVS} active={env} href={(e) => trendHref(e, view)} text={(e) => t(`costs.trendViews.envs.${e}`)} testId="costs-trend-env" />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm text-fg-muted" aria-hidden="true">{t('costs.trendViews.viewLabel')}</span>
          <PillNav label={t('costs.trendViews.viewLabel')} items={viewsFor(env)} active={view} href={(v) => trendHref(env, v)} text={(v) => t(`costs.trendViews.views.${v}`)} testId="costs-trend-view" />
        </div>
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-3 border-t border-border pt-4 lg:grid-cols-4" aria-label={t('costs.trendViews.scopeLabel')} data-testid="costs-trend-scope">
        {tiles.map((x) => (
          <div key={x.key} className="min-w-0">
            <dt className="text-xs text-fg-muted">{x.label}</dt>
            <dd className={`mt-0.5 text-lg font-semibold tabular-nums whitespace-nowrap ${x.tone ?? 'text-fg'}`} data-testid={`costs-trend-scope-${x.key}`}>{x.value}</dd>
          </div>
        ))}
      </dl>
    </HelpCard>
  );
}
