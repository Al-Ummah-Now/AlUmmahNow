import { CostThresholds, MyCostAlerts } from '../CostAlertForms';
import { CostsLoadError, loadCosts } from '../frame';
import { CostsHashRedirect } from '../HashRedirect';
import { RelatedSettings, SettingsPage } from '@/components/settings';

export const dynamic = 'force-dynamic';

/**
 * Costs › Alerts: the admin's own alert emails and, for super admins (ops:manage), the alert settings everyone shares
 * (budget, thresholds). Until 2026-12-09 this tab also held the rates and the connections (/costs/settings, "Alerts
 * and connections"); middleware.ts sends that old path here and the hash redirect below forwards #connections and #rates.
 * One Save for both forms, last.
 */
export default async function CostsAlertsPage() {
  const ctx = await loadCosts();
  // The layout says when the admin may not read costs
  if (ctx.noAccess) return null;
  const { d, session } = ctx;
  return (
    <>
      <CostsLoadError ctx={ctx} />
      <CostsHashRedirect tab="alerts" />
      {d && (
        <SettingsPage tab="alerts" canSave className={`grid grid-cols-1 gap-6 ${d.canManage ? 'xl:grid-cols-5' : ''}`}>
          <div className={`min-w-0 ${d.canManage ? 'xl:col-span-2' : 'max-w-2xl'}`}>
            <MyCostAlerts me={d.me} accountEmail={session?.user.email ?? null} digest={d.settings} />
          </div>
          {d.canManage && (
            <div className="min-w-0 xl:col-span-3">
              <CostThresholds settings={d.settings} />
              <RelatedSettings settingId="costs-thresholds" />
            </div>
          )}
        </SettingsPage>
      )}
    </>
  );
}
