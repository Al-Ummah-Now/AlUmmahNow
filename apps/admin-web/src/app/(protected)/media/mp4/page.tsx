import { getMp4Missing } from '@/lib/api/admin';
import { logger } from '@/lib/logger';
import { Mp4Missing } from '../Mp4Missing';
import { requireTab } from '@/lib/area-access';

export const dynamic = 'force-dynamic';

/** Media pipeline › Progressive MP4s: "Make missing MP4s (most viewed first)", super admins only. */
export default async function MediaMp4Page() {
  if (!(await requireTab('/media', 'mp4'))) return null;
  let run;
  try {
    const result = await getMp4Missing();
    run = result.ok ? result.data : undefined;
  } catch (error) {
    logger.error('[media] Failed to load the missing MP4s run', { error: error instanceof Error ? error.message : String(error) });
  }
  return <Mp4Missing initial={run ?? null} failed={run === undefined} />;
}
