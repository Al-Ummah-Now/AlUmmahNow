import type { DiscoveryAdminState } from '@al-ummah/shared-types';
import { getDiscoveryState } from '@/lib/api/discovery';
import { getI18n } from '@/i18n/server';
import { requireTab } from '@/lib/area-access';
import { ErrorAlert } from '@/components/ui';
import { logger } from '@/lib/logger';
import { DiscoveryTab, type DiscoveryTabId } from './DiscoveryAdmin';

/** The page's state, or null when it could not be read (logged; the tab says so) */
export async function loadDiscovery(): Promise<DiscoveryAdminState | null> {
  try {
    return await getDiscoveryState();
  } catch (error) {
    logger.error('[discovery] Failed to load', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** One tab of Discovery, for its route's page */
export async function DiscoveryTabPage({ tab }: { tab: DiscoveryTabId }) {
  if (!(await requireTab('/discovery', tab))) return null;
  const { t } = await getI18n();
  const state = await loadDiscovery();
  return state ? <DiscoveryTab tab={tab} initial={state} /> : <ErrorAlert testId="discovery-load-error">{t('discovery.loadError')}</ErrorAlert>;
}
