/** Server: is the live jobs dashboard on (Features page, `jobsDashboard`)? When that cannot be read, no: the earlier pages need nothing new. */
import { listFeatures } from '@/lib/api/features';
import { logger } from '@/lib/logger';

export async function jobsDashboardOn(): Promise<boolean> {
  try {
    return (await listFeatures()).items.some((f) => f.key === 'jobsDashboard' && f.effective);
  } catch (e) {
    logger.warn('[jobs] The dashboard switch could not be read', { error: e instanceof Error ? e.message : String(e) });
    return false;
  }
}
