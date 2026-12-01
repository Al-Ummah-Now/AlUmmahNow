import { getCostDatabases } from '@/lib/api/costs';
import type { CostDatabases } from '@/lib/api/costs-types';
import { AdminApiError } from '@/lib/api/errors';
import { SectionLoadError } from '@/components/SectionLoadError';
import { logger } from '@/lib/logger';
import { DatabasesSection } from '../DatabasesSection';
import { DatabaseSettings } from '../DatabaseSettings';
import { getI18n } from '@/i18n/server';
import { opsFormats } from '../../operations/model';

export const dynamic = 'force-dynamic';

/** Costs › Databases: each D1 database's size against the limit, and (super admins) the warning levels. */
export default async function CostsDatabasesPage() {
  const [{ t, locale }, databases] = await Promise.all([
    getI18n(),
    getCostDatabases().catch((e): CostDatabases | null => {
      logger.error('[costs] Failed to load the databases', { error: e instanceof Error ? e.message : String(e), status: e instanceof AdminApiError ? e.status : undefined });
      return null;
    }),
  ]);
  const f = opsFormats(locale);
  // This tab reads its own endpoint, not the dashboard: a dashboard failure only drops the header's data age.
  // The layout says when the admin may not read costs (getCostDatabases is ops:read too)
  return (
    <>
      {databases ? (
        <DatabasesSection data={databases} t={t} f={f} settings={databases.canManage ? <DatabaseSettings data={databases} /> : null} />
      ) : (
        <SectionLoadError testId="costs-databases-error" message={t('costs.databases.loadFailed')} retry={t('common.retry')} />
      )}
    </>
  );
}
