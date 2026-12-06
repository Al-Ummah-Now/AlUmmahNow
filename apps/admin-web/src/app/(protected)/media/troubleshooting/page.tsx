import { getTranscodeTroubleshoot } from '@/lib/api/admin';
import { logger } from '@/lib/logger';
import { tryVideoFailures } from '@/lib/api/failures';
import { failureIds } from '@/lib/video-failure';
import { TranscodeTroubleshooting } from '../TranscodeTroubleshooting';
import { requireTab } from '@/lib/area-access';
import { getI18n } from '@/i18n/server';
import { RelatedSettings, costsLinks } from '@/components/costs/related';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Media pipeline › Troubleshooting: the transcode jobs, their stages and the Cloudflare figures (TranscodeTroubleshooting.tsx);
 * `?video=<id>` focuses one video (the Errors page, the needs-action items and Processing's Logs link here).
 */
export default async function MediaTroubleshootingPage({ searchParams }: PageProps) {
  const access = await requireTab('/media', 'troubleshooting');
  if (!access) return null;
  const params = await searchParams;
  const videoParam = Array.isArray(params.video) ? params.video[0] : params.video;
  const focusVideo = typeof videoParam === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(videoParam) ? videoParam : null;
  let troubleshoot = null;
  try {
    const result = await getTranscodeTroubleshoot(focusVideo);
    if (result.ok) troubleshoot = result.data;
    else logger.warn('[media] Troubleshoot view unavailable', { status: result.status });
  } catch (error) {
    logger.error('[media] Failed to load the troubleshoot view', { error: error instanceof Error ? error.message : String(error) });
  }
  // Why the failed ones failed: the linked video first, then the panel's jobs
  const known = await tryVideoFailures(
    failureIds([
      ...(focusVideo ? [{ id: focusVideo, failed: true }] : []),
      ...(troubleshoot?.jobs?.items ?? []).map((j) => ({ id: j.videoId, failed: j.state === 'failed' })),
    ]),
  );
  const { t } = await getI18n();
  return (
    <>
      <div className="mb-4"><RelatedSettings items={costsLinks(['containers'], access.ops, t)} t={t} testId="transcode-costs-links" /></div>
      <TranscodeTroubleshooting initial={troubleshoot} canSetToken={access.superAdmin === true} focusVideo={focusVideo} failures={known} />
    </>
  );
}
