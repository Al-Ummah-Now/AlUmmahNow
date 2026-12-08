import { CostThresholds, MyCostAlerts } from '../CostAlertForms';
import { CostConnections } from '../CostConnections';
import { CostRatesForm } from '../CostRatesForm';
import { CostsLoadError, loadCosts } from '../frame';
import { RelatedSettings } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Costs › Alerts and connections: the admin's own alert emails and, for super admins (ops:manage), the alert
 * settings (budget, thresholds), the vendor and Cloudflare rates every estimate uses, and the collector's connections.
 */
export default async function CostsSettingsPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, session } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && (
        <>
          <div className={`grid grid-cols-1 gap-6 ${d.canManage ? 'xl:grid-cols-5' : ''}`}>
            <div className={`min-w-0 ${d.canManage ? 'xl:col-span-2' : 'max-w-2xl'}`}>
              <MyCostAlerts me={d.me} accountEmail={session?.user.email ?? null} digest={d.settings} />
            </div>
            {d.canManage && (
              <div className="min-w-0 xl:col-span-3">
                <CostThresholds settings={d.settings} />
                <RelatedSettings settingId="costs-thresholds" />
              </div>
            )}
          </div>
          {d.canManage && d.rates && (
            <div className="min-w-0">
              <CostRatesForm view={d.rates} />
            </div>
          )}
          {d.canManage && (
            <div className="min-w-0">
              <CostConnections connections={d.connections} releaseInUse={d.collector.tokenSource === 'release'} />
              <RelatedSettings settingId="costs-connections" />
            </div>
          )}
        </>
      )}
    </>
  );
}
