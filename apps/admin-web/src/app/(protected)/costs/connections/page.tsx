import { CostConnections } from '../CostConnections';
import { CollectorJobs } from '../CostJobs';
import { CostRatesForm } from '../CostRatesForm';
import { CostsLoadError, loadCosts } from '../frame';
import { requireTab } from '@/lib/area-access';
import { RelatedSettings } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Costs › Connections: vendor setup, for super admins (ops:manage) only. First the keys the collector reads costs
 * with, then the vendor and Cloudflare rates every estimate uses (owner, 2026-12-09). Anyone else never sees the tab
 * (nav-model SUB_PAGES) and a link here takes them to their first Costs tab.
 */
export default async function CostsConnectionsPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  if (!(await requireTab('/costs', 'connections'))) return null;
  const { d } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d?.canManage && (
        <>
          <div className="min-w-0">
            <CostConnections connections={d.connections} releaseInUse={d.collector.tokenSource === 'release'} jobs={d.jobs ?? []} />
            <RelatedSettings settingId="costs-connections" />
          </div>
          {/* Every collector job with its last run and Run now (owner 2026-12-09: always a manual trigger) */}
          <div className="min-w-0">
            <CollectorJobs initial={d.jobs ?? []} canManage={d.canManage} />
          </div>
          {d.rates && (
            <div className="min-w-0">
              <CostRatesForm view={d.rates} />
            </div>
          )}
        </>
      )}
    </>
  );
}
