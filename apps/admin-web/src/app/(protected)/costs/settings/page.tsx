import { CostThresholds, MyCostAlerts } from '../CostAlertForms';
import { CostConnections } from '../CostConnections';
import { CostsLoadError, loadCosts } from '../frame';
import { RelatedSettings, costsLinks } from '@/components/costs/related';

export const dynamic = 'force-dynamic';

/**
 * Costs › Alerts and connections: the admin's own alert emails and, for super admins (ops:manage), the alert
 * settings (budget, thresholds) and the collector's connections.
 */
export default async function CostsSettingsPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, session, t } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      {d && (
        <>
          {/* The budget and what each credential reads live on the Overview (COSTS-ACCURACY related settings) */}
          <RelatedSettings
            items={[...costsLinks(['budget'], true, t), { id: 'costs-ledger', path: '/costs', anchor: 'costs-ledger', label: t('costs.related.backConnections'), allowed: true }]}
            t={t}
            testId="costs-settings-links"
          />
          <div className={`grid grid-cols-1 gap-6 ${d.canManage ? 'xl:grid-cols-5' : ''}`}>
            <div className={`min-w-0 ${d.canManage ? 'xl:col-span-2' : 'max-w-2xl'}`}>
              <MyCostAlerts me={d.me} accountEmail={session?.user.email ?? null} digest={d.settings} />
            </div>
            {d.canManage && (
              <div className="min-w-0 xl:col-span-3">
                <CostThresholds settings={d.settings} />
              </div>
            )}
          </div>
          {d.canManage && <CostConnections connections={d.connections} releaseInUse={d.collector.tokenSource === 'release'} />}
        </>
      )}
    </>
  );
}
