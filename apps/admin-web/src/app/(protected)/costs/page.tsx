import { BudgetSection, CollectorFailures, EnvsPanel, ProductsPanel } from './sections';
import { CostsLoadError, loadCosts } from './frame';
import { CostsHashRedirect } from './HashRedirect';

export const dynamic = 'force-dynamic';

/**
 * Costs › Overview: month to date against the budget with the forecast, the idle cost and open cost alerts, the
 * collector's failures, and the breakdown by product and environment. The other tabs: layout.tsx.
 */
export default async function CostsPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, t, f, locale } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      <CostsHashRedirect />
      {d && (
        <>
          <CollectorFailures d={d} t={t} f={f} />
          <BudgetSection d={d} t={t} f={f} />
          {/* Side by side only on very wide screens: at 1280-1440 px the product table's last column was cut off */}
          <div className="grid grid-cols-1 gap-6 min-[1800px]:grid-cols-5">
            <div className="min-w-0 min-[1800px]:col-span-3"><ProductsPanel d={d} t={t} f={f} locale={locale} /></div>
            <div className="min-w-0 min-[1800px]:col-span-2"><EnvsPanel d={d} t={t} f={f} /></div>
          </div>
        </>
      )}
    </>
  );
}
