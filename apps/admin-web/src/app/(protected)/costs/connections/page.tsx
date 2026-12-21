import { CostConnections } from '../CostConnections';
import { CollectorJobs } from '../CostJobs';
import { CostsLoadError, loadCosts } from '../frame';
import { redirectOldAnchor, requireTab } from '@/lib/area-access';
import { CONNECTIONS_ANCHORS } from '@/lib/area-anchors';
import { AreaAnchorRedirect, RelatedSettings, SettingsPage } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Costs › Connections: vendor setup, for super admins (ops:manage) only: the collector's jobs, then the keys it reads
 * costs with and their one Save (owner 2026-12-20: a Save is the end of its page; the rates are their own tab). Anyone
 * else never sees the tab (nav-model SUB_PAGES) and a link here takes them to their first Costs tab.
 */
export default async function CostsConnectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  if (!(await requireTab('/costs', 'connections'))) return null;
  await redirectOldAnchor('/costs/connections', searchParams, CONNECTIONS_ANCHORS);
  const { d } = ctx;
  return (
    <>
      <AreaAnchorRedirect area="/costs/connections" extra={CONNECTIONS_ANCHORS} />
      <CostsLoadError ctx={ctx} />
      {d?.canManage && (
        <>
          {/* Every collector job with its last run and Run now (owner 2026-12-09: always a manual trigger) */}
          <div className="min-w-0">
            <CollectorJobs initial={d.jobs ?? []} canManage={d.canManage} />
          </div>
          <SettingsPage tab="connections" canSave className="min-w-0">
            <CostConnections connections={d.connections} releaseInUse={d.collector.tokenSource === 'release'} jobs={d.jobs ?? []} />
            <RelatedSettings settingId="costs-connections" />
          </SettingsPage>
        </>
      )}
    </>
  );
}
