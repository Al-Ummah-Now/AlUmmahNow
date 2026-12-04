import { notFound } from 'next/navigation';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { StudioTitlesEditor } from '@/components/studio/editor/StudioTitlesEditor';
import { getVideoById } from '@/lib/api/videos';
import { isValidContentId } from '@/lib/embed/params';
import { can } from '@/lib/studio/permissions';
import { requireStudioPage } from '@/lib/studio/server';

export default async function StudioTitlesPage({ params }: { params: Promise<{ locale: string; channelId: string; videoId: string }> }) {
  const { locale, channelId, videoId } = await params;
  if (!isValidContentId(videoId)) notFound();
  const access = await requireStudioPage(channelId, ['content', 'videos', videoId, 'titles']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;
  const video = await getVideoById(videoId);
  if (!video || video.channelId !== channelId) notFound();
  return <StudioTitlesEditor locale={locale} channelId={channelId} video={video} canPublish={can(access.role, 'video.upload') && access.features.upload === true} />;
}
