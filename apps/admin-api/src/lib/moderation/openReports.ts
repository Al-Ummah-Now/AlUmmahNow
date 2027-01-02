import { noteOpenReport, syncOpenReports } from '@al-ummah/shared-types';
import type { AdminBindings } from '../../base/types';
import { logger } from '../logger';

type Env = Pick<AdminBindings, 'REPORTS_DB' | 'SEARCH_DB'>;

/** After a report was filed or decided: whether its video has one that waits (no ads beside it). Never throws: the 5-minute run puts it right. */
export async function noteVideoReport(env: Env, entityType: string, entityId: string): Promise<void> {
  if (entityType !== 'video' || !env.SEARCH_DB) return;
  await noteOpenReport(env.REPORTS_DB as never, env.SEARCH_DB as never, entityId).catch((error) => logger.warn('[Ads] Open report of a video not noted; the next run does it', { videoId: entityId, error: String(error) }));
}

/** Every 5 minutes: what a report or a decision could not write. Never throws; api-videos says on the Errors page when no run is complete. */
export async function runOpenReports(env: Env): Promise<void> {
  if (!env.SEARCH_DB) return logger.error('[Ads] SEARCH_DB is not bound: videos with an open report not noted, so no video has ads beside it');
  try {
    const out = await syncOpenReports(env.REPORTS_DB as never, env.SEARCH_DB as never);
    if (out.added || out.removed) logger.info('[Ads] Videos with an open report corrected', out);
  } catch (error) {
    logger.error('[Ads] Videos with an open report not read', { error: String(error) });
  }
}
