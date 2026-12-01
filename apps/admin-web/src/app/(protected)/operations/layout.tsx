import { PageTabs } from '@/components/PageTabs';
import { ErrorAlert } from '@/components/ui';
import { getAdminSession } from '@/lib/auth';
import { canReadOps } from '@/lib/roles';
import { getI18n } from '@/i18n/server';

/**
 * Operations (docs/admin/LIVE_OPS.md Part A): platform health and usage of one environment from the hourly
 * collector's rollups (admin-api /api/ops, ops:read), split into tabs (owner, 2026-11-30): Overview (capacity,
 * the figures and open alerts), then one tab per kind of resource (Workers, Databases, Storage, Queues, KV,
 * Durable Objects) with its charts and resources. Each tab is its own route and loads only its own data; the
 * environment and the range are kept from tab to tab. Spend lives on Costs (owner, 2026-11-21).
 */
export default async function OperationsLayout({ children }: { children: React.ReactNode }) {
  const { t } = await getI18n();
  const session = await getAdminSession();
  if (!canReadOps(session?.user.role)) {
    return <ErrorAlert testId="ops-no-access">{t('operations.noAccess')}</ErrorAlert>;
  }
  return (
    <div>
      <div className="mb-4 max-w-3xl">
        <h1 className="text-3xl font-bold text-fg">{t('operations.title')}</h1>
        <p className="text-fg-muted mt-1">{t('operations.subtitle')}</p>
      </div>
      <PageTabs area="/operations" label="subPages.operations.label" keep={['env', 'range']} testId="ops-tabs" tabTestIdPrefix="ops-tab-" />
      {children}
    </div>
  );
}
