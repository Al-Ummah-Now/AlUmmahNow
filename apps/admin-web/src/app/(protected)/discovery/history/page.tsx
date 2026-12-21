import { discoveryHistory } from '@/lib/api/discovery';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { DiscoveryHistory } from '../DiscoveryAdmin';
import { loadDiscovery } from '../DiscoveryTabPage';

export const dynamic = 'force-dynamic';

/** Discovery › History: the latest changes to any tab. */
export default async function DiscoveryHistoryPage() {
  if (!(await requireTab('/discovery', 'history'))) return null;
  const { t } = await getI18n();
  const [state, history] = await Promise.all([loadDiscovery(), discoveryHistory(20).catch(() => [])]);
  return state ? <DiscoveryHistory initial={state} history={history} /> : <ErrorAlert testId="discovery-load-error">{t('discovery.loadError')}</ErrorAlert>;
}
