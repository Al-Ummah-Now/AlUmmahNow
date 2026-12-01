import { listThumbnailRuns } from '@/lib/api/admin';
import type { ThumbnailRun } from '@/lib/api/types';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { LiveRefresh } from '@/components/LiveRefresh';
import { logger } from '@/lib/logger';
import { ThumbnailRepairPanel } from './ThumbnailRepairPanel';

export const dynamic = 'force-dynamic';

/**
 * Media pipeline › Thumbnails: the thumbnail shape check and repair (a queued job with retries; a failed run has
 * Retry here and on the Errors page). It was a panel of the old Processing page.
 */
export default async function MediaThumbnailsPage() {
  if (!(await requireTab('/media', 'thumbnails'))) return null;
  const { locale } = await getI18n();
  let runs: ThumbnailRun[] | null = null;
  try {
    runs = (await listThumbnailRuns()).runs;
  } catch (error) {
    logger.error('[media] Failed to load thumbnail runs', { error: error instanceof Error ? error.message : String(error) });
  }
  return (
    <>
      <LiveRefresh topics={['uploads']} />
      <ThumbnailRepairPanel runs={runs} locale={locale} />
    </>
  );
}
