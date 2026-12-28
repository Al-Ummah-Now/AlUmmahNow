import { notFound } from 'next/navigation';
import { VideoAnalytics } from '@/components/studio/analytics/VideoAnalytics';
import { collaborationTexts } from '@/components/collaborations/strings';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { getCollaborationForStudio } from '@/lib/api/studio-analytics';
import { isValidContentId } from '@/lib/embed/params';
import { requireStudioPage } from '@/lib/studio/server';

interface Props {
  params: Promise<{ locale: string; channelId: string; collaborationId: string }>;
}

/** The numbers of a video this channel is credited on, while the video's channel shares them (AUN-958). */
export default async function StudioCollaborationAnalyticsPage({ params }: Props) {
  const { locale, channelId, collaborationId } = await params;
  if (!isValidContentId(collaborationId)) notFound();
  const access = await requireStudioPage(channelId, ['content', 'collaborations', collaborationId, 'analytics']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const row = await getCollaborationForStudio(collaborationId);
  if (!row?.item || row.item.kind !== 'video' || row.channel.id !== channelId || row.state !== 'accepted' || !row.analytics) notFound();
  return (
    <VideoAnalytics
      locale={locale}
      channelId={channelId}
      videoId={row.item.id}
      collaborationId={collaborationId}
      title={row.item.titleLocalized?.[locale] || row.item.title}
      backHref={`/${locale}/studio/${encodeURIComponent(channelId)}/content/collaborations?view=joined`}
      backLabel={collaborationTexts(locale).joined}
    />
  );
}
