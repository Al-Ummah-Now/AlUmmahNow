import { CostsFrame, loadCosts, noCostsAccess } from './frame';

/**
 * Costs (COST-1, owner: "build infra, set a place in admin to set token"), split into tabs (owner, 2026-11-30):
 * Overview, Cloudflare, Trend and drivers, Fixed costs, Databases, Alerts and connections, each its own route. The
 * header, the tabs and the banners stay here while the tabs change (error.tsx keeps them when a tab fails). All
 * spend lives here, none on Operations (owner, 2026-11-21). Data: admin-api GET /api/costs (ops:read).
 */
export default async function CostsLayout({ children }: { children: React.ReactNode }) {
  const ctx = await loadCosts();
  if (ctx.noAccess) return noCostsAccess(ctx.t);
  return <CostsFrame ctx={ctx}>{children}</CostsFrame>;
}
