import { parseCostFilter } from '@al-ummah/shared-types';
import { canManageCreators } from '@/lib/roles';
import { RelatedSettings } from '@/components/settings';
import { BudgetSection, CollectorFailures, EnvsPanel, ProductsPanel } from './sections';
import { CostsLoadError, loadCosts } from './frame';
import { CostsHashRedirect } from './HashRedirect';
import { LedgerSection, relatedSettingFor } from './ledger';
import { PlansForm } from './PlansForm';
import { AiSpendPanel } from './AiSpend';

export const dynamic = 'force-dynamic';

/**
 * Costs › Overview: every vendor and product with its days and provenance (COSTS-ACCURACY ledger, filtered by
 * ?vendor=&product=), month to date against the budget with the forecast, the idle cost and open cost alerts, the
 * collector's failures, and the breakdown by product and environment. With a filter only the ledger and its plans
 * show: the budget and breakdowns are the whole platform's. The other tabs: layout.tsx.
 */
export default async function CostsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, t, f, locale, session } = ctx;
  const filter = parseCostFilter(await searchParams);
  const role = session?.user.role;
  const access = { manage: d?.canManage === true, content: canManageCreators(role) };
  const filtered = filter.vendor !== null;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      <CostsHashRedirect />
      {d && (
        <>
          <CollectorFailures d={d} t={t} f={f} />
          {!filtered && <BudgetSection d={d} t={t} f={f} />}
          <LedgerSection d={d} t={t} f={f} locale={locale} filter={filter} access={access} plansForm={d.ledger && access.manage ? <PlansForm plans={{ workers_paid: d.ledger.plans.workers_paid, r2_paid: d.ledger.plans.r2_paid }} /> : null} related={<RelatedSettings settingId={relatedSettingFor(filter)} />} />
          {!filtered && (
            /* Side by side only on very wide screens: at 1280-1440 px the product table's last column was cut off */
            <div className="grid grid-cols-1 gap-6 min-[1800px]:grid-cols-5">
              <div className="min-w-0 min-[1800px]:col-span-3"><ProductsPanel d={d} t={t} f={f} locale={locale} /></div>
              <div className="min-w-0 min-[1800px]:col-span-2"><EnvsPanel d={d} t={t} f={f} /></div>
            </div>
          )}
          {!filtered && <AiSpendPanel d={d} t={t} f={f} locale={locale} />}
        </>
      )}
    </>
  );
}
