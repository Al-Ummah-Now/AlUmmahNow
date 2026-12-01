import { MoversSection, TrendPanel } from '../sections';
import { DriversSection } from '../details';
import { CostsLoadError, loadCosts } from '../frame';

export const dynamic = 'force-dynamic';

/** Costs › Trend and drivers: the 30-day trend per environment and source, the biggest drivers and the top movers. */
export default async function CostsTrendPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, t, f, locale } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && (
        <>
          <TrendPanel d={d} t={t} f={f} locale={locale} />
          <DriversSection d={d} t={t} f={f} />
          <MoversSection d={d} t={t} locale={locale} />
        </>
      )}
    </>
  );
}
