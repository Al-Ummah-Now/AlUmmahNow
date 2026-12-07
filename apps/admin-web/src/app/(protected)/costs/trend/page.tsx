import { MoversSection, TrendPanel } from '../sections';
import { DriversSection } from '../details';
import { CostsLoadError, loadCosts } from '../frame';
import { TrendToolbar } from '../TrendToolbar';
import { parseTrendEnv, parseTrendView } from '../trendViews';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Costs › Trend and drivers: the 30-day trend, the biggest drivers and the top movers, for every
 * environment or one (?env=all|production|stage|qa), by resource, by type or by environment
 * (?view=resource|type|env), as Azure's cost views do (owner, 2026-12-06).
 */
export default async function CostsTrendPage({ searchParams }: PageProps) {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const params = await searchParams;
  const env = parseTrendEnv(params.env);
  const view = parseTrendView(params.view, env);
  const { d, t, f, locale } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && (
        <>
          <TrendToolbar d={d} t={t} f={f} env={env} view={view} />
          <TrendPanel d={d} t={t} f={f} locale={locale} env={env} view={view} />
          <DriversSection d={d} t={t} f={f} env={env} view={view} />
          <MoversSection d={d} t={t} locale={locale} env={env} />
        </>
      )}
    </>
  );
}
