import { getTranscodeTroubleshoot } from '@/lib/api/admin';
import { isSuperAdmin } from '@/lib/roles';
import { logger } from '@/lib/logger';
import { tryVideoFailures } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { TranscodeTroubleshooting } from '../TranscodeTroubleshooting';
import { requireMediaManage } from '../access';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Delivery › Troubleshooting: the transcode jobs, their stages and the Cloudflare figures (TranscodeTroubleshooting.tsx);
 * `?video=<id>` focuses one video (the Errors page and the needs-action items link here).
 */
export default async function DeliveryTroubleshootingPage({ searchParams }: PageProps) {
  const session = await requireMediaManage();
  const params = await searchParams;
  const videoParam = Array.isArray(params.video) ? params.video[0] : params.video;
  const focusVideo = typeof videoParam === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(videoParam) ? videoParam : null;
  let troubleshoot = null;
  try {
    const result = await getTranscodeTroubleshoot(focusVideo);
    if (result.ok) troubleshoot = result.data;
    else logger.warn('[delivery] Troubleshoot view unavailable', { status: result.status });
  } catch (error) {
    logger.error('[delivery] Failed to load the troubleshoot view', { error: error instanceof Error ? error.message : String(error) });
  }
  // Why the failed ones failed: the linked video first, then the panel's jobs
  const known = await tryVideoFailures(
    failureIds([
      ...(focusVideo ? [{ id: focusVideo, failed: true }] : []),
      ...(troubleshoot?.jobs?.items ?? []).map((j) => ({ id: j.videoId, failed: j.state === 'failed' })),
    ]),
  );
  return <TranscodeTroubleshooting initial={troubleshoot} canSetToken={isSuperAdmin(session?.user.role)} focusVideo={focusVideo} failures={known} />;
}
