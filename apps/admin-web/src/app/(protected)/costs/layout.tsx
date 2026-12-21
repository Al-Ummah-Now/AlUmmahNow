import { AreaDrafts } from '@/components/settings';
import { CostsFrame, loadCosts, noCostsAccess } from './frame';

/**
 * Costs (COST-1, owner: "build infra, set a place in admin to set token"), split into tabs (owner, 2026-11-30):
 * Overview, Cloudflare, Trend and drivers, Fixed costs, Alerts, and, for super admins only, Connections and Rates (the
 * one "Alerts and connections" tab was split on 2026-12-09, the rates on 2026-12-20), each its own route. Databases moved to Operations › D1. The
 * header, the tabs and the banners stay here while the tabs change (error.tsx keeps them when a tab fails). All
 * spend lives here, none on Operations (owner, 2026-11-21). Data: admin-api GET /api/costs (ops:read).
 */
export default async function CostsLayout({ children }: { children: React.ReactNode }) {
  const ctx = await loadCosts();
  if (ctx.noAccess) return noCostsAccess(ctx.t);
  return (
    <AreaDrafts name="costs">
      <CostsFrame ctx={ctx}>{children}</CostsFrame>
    </AreaDrafts>
  );
}
