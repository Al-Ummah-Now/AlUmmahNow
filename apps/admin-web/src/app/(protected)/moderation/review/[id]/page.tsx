import { notFound } from 'next/navigation';
import { getReviewDetail, type ReviewDetailView } from '@/lib/api/review';
import { getVideo } from '@/lib/api/content';
import { AdminApiError } from '@/lib/api/errors';
import { getI18n } from '@/i18n/server';
import { ErrorAlert, linkClass } from '@/components/ui';
import { getAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { canManageReviewSettings, isSuperAdmin } from '@/lib/roles';
import { ReviewWorkspace } from './ReviewWorkspace';
import { ReturnLink } from '@/components/ReturnLink';
import { brandHostSet } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ id: string }>;
}

/** One review (docs/specs/VIDEO-REVIEW.md §7): player, flagged frames, transcript, reasons, decision. */
export default async function ReviewPage({ params }: PageProps) {
  const { id } = await params;
  const { t } = await getI18n();
  let detail: ReviewDetailView | null = null;
  let failed = false;
  try {
    detail = await getReviewDetail(id);
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) notFound();
    failed = true;
    logger.error('[review] Failed to load the review', { id, error: e instanceof Error ? e.message : String(e) });
  }
  const role = (await getAdminSession().catch(() => null))?.user.role;
  // The admin preview: every ready copy, signed for admins (the same as the video page)
  let media: { playUrl: string | null; videoUrl: string | null; sources?: ReadonlyArray<{ src: string }>; poster: string | null; processing?: boolean } = { playUrl: null, videoUrl: null, poster: null };
  if (detail?.review.subject_type === 'video') {
    try {
      const v = (await getVideo(detail.review.subject_id)) as unknown as { playUrl?: string | null; videoUrl?: string | null; sources?: ReadonlyArray<{ src: string }>; thumbnailUrl?: string | null; status?: string };
      media = { playUrl: v.playUrl ?? null, videoUrl: v.videoUrl ?? null, sources: v.sources, poster: v.thumbnailUrl ?? null, processing: v.status === 'processing' };
    } catch (e) {
      logger.warn('[review] Preview unavailable', { id, error: e instanceof Error ? e.message : String(e) });
    }
  } else if (detail?.review.subject_type === 'livestream') {
    // A live stream's recording: its HLS playlist, already signed by api-videos
    media = { playUrl: detail.subject?.playUrl ?? null, videoUrl: null, poster: detail.subject?.posterUrl ?? null };
  }
  const brand = pageBrand();
  const page = detail?.subject && detail.review.subject_type !== 'livestream' ? `https://${brand.site}/${detail.review.subject_type === 'post' ? 'post' : 'video'}/${encodeURIComponent(detail.subject.id)}` : null;
  const childSafetyHref = isSuperAdmin(role) ? `/moderation/csam${page ? `?${new URLSearchParams({ prefill: page })}` : ''}` : null;
  return (
    <div className="space-y-6">
      <p>
        <ReturnLink list="/moderation/review" className={linkClass} data-testid="review-back">
          <span aria-hidden="true" className="inline-block rtl:rotate-180">&larr;</span> {t('review.back')}
        </ReturnLink>
      </p>
      {failed && <ErrorAlert testId="review-detail-error">{t('review.failed')}</ErrorAlert>}
      {detail && <ReviewWorkspace detail={detail} media={media} pictureHosts={[...brandHostSet(brand, 'images', 'media')]} childSafetyHref={childSafetyHref} canCheckAgain={canManageReviewSettings(role)} />}
    </div>
  );
}
