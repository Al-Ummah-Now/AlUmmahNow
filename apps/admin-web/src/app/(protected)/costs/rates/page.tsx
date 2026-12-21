import { CostRatesForm } from '../CostRatesForm';
import { PlansForm } from '../PlansForm';
import { CostsLoadError, loadCosts } from '../frame';
import { requireTab } from '@/lib/area-access';
import { SettingsPage } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Costs › Rates: the plans the account is on and the vendor and Cloudflare rates every estimate uses (owner,
 * 2026-12-09), for super admins (ops:manage) only, with one Save for both, last.
 */
export default async function CostsRatesPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  if (!(await requireTab('/costs', 'rates'))) return null;
  const { d } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d?.canManage && (
        <SettingsPage tab="rates" canSave={!!d.ledger || !!d.rates}>
          {d.ledger && <PlansForm plans={{ workers_paid: d.ledger.plans.workers_paid, r2_paid: d.ledger.plans.r2_paid }} />}
          {d.rates && <CostRatesForm view={d.rates} />}
        </SettingsPage>
      )}
    </>
  );
}
