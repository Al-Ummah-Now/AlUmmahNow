import { notFound } from 'next/navigation';
import { BackLink } from '@/components/content/parts';
import { ErrorAlert } from '@/components/ui';
import { getI18n } from '@/i18n/server';
import { getVideo } from '@/lib/api/content';
import { AdminApiError } from '@/lib/api/errors';
import { getKidsCheck } from '@/lib/api/kids-check';
import type { KidsCheckDetailView } from '@/lib/api/kids-check-types';
import { getAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { captionJobHref } from '@/lib/jobs/caption-job-href';
import { navAccessFor } from '@/lib/nav-access-for';
import { isReviewOnly } from '@/lib/roles';
import { KidsCheckItem } from './KidsCheckItem';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

/** One video for kids: what the check found, with its evidence, and what a person decides. */
export default async function KidsCheckItemPage({ params }: PageProps) {
  const { id } = await params;
  const { t } = await getI18n();
  let detail: KidsCheckDetailView | null = null;
  try {
    detail = await getKidsCheck(id);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    logger.error('[kids-check] Failed to load the video', { id, error: e instanceof Error ? e.message : String(e) });
  }
  // The admin preview: Bunny HLS signed for admins (the same as the video page). A held video is looked at in the child safety queue
  let media: { playUrl: string | null; videoUrl: string | null; sources?: ReadonlyArray<{ src: string }> } = { playUrl: null, videoUrl: null };
  if (detail && !detail.held) {
    try {
      const v = (await getVideo(id)) as unknown as { playUrl?: string | null; videoUrl?: string | null; sources?: ReadonlyArray<{ src: string }> };
      media = { playUrl: v.playUrl ?? null, videoUrl: v.videoUrl ?? null, sources: v.sources };
    } catch (e) {
      logger.warn('[kids-check] Preview unavailable', { id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  const role = (await getAdminSession())?.user.role;
  const transcriptHref = detail?.transcriptJob ? ((await captionJobHref(navAccessFor(role)))?.(detail.transcriptJob) ?? null) : null;
  return (
    <div className="space-y-6">
      <BackLink href="/moderation/review/kids" label={t('kidsCheck.back')} testId="kids-back" />
      {detail ? <KidsCheckItem key={detail.contentKey} detail={detail} media={media} videoPage={!isReviewOnly(role)} transcriptHref={transcriptHref} /> : <ErrorAlert testId="kids-check-error">{t('kidsCheck.loadError')}</ErrorAlert>}
    </div>
  );
}
