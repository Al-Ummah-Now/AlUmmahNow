import { getHdrCheck } from '@/lib/api/admin';
import { logger } from '@/lib/logger';
import { HdrCheck } from '../HdrCheck';
import { requireMediaManage } from '../access';

export const dynamic = 'force-dynamic';

/** Delivery › HDR check: videos published in HDR colours before every rendition became standard colour, and their re-encode. */
export default async function DeliveryHdrPage() {
  await requireMediaManage();
  let hdr;
  try {
    const result = await getHdrCheck();
    hdr = result.ok ? result.data : undefined;
  } catch (error) {
    logger.error('[delivery] Failed to load the HDR check', { error: error instanceof Error ? error.message : String(error) });
  }
  return <HdrCheck initial={hdr ?? null} failed={hdr === undefined} />;
}
