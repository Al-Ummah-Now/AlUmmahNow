import { noteOpenReport } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { logger } from '../logger';

/** After a report was filed or decided: whether its video has one that waits (no ads beside it). Never throws: the 5-minute run puts it right. */
export async function noteVideoReport(env: Pick<AdminBindings, 'REPORTS_DB' | 'SEARCH_DB'>, entityType: string, entityId: string): Promise<void> {
  if (entityType !== 'video' || !env.SEARCH_DB) return;
  await noteOpenReport(env.REPORTS_DB as never, env.SEARCH_DB as never, entityId).catch((error) => logger.warn('[Ads] Open report of a video not noted; the next run does it', { videoId: entityId, error: String(error) }));
}
