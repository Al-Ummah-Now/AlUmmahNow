import { hasOnlyPlaceholderTitles, isShortOrFlag, SHORT_MAX_SECONDS } from '@al-ummah/shared-types';
import { captionTitleStatus } from '@/lib/api/translate';
import { isValidContentId } from '@/lib/embed/params';
import { notFound } from 'next/navigation';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { StudioVideoEditor } from '@/components/studio/editor/StudioVideoEditor';
import { getServerAuthContext } from '@/lib/api/server-auth';
import { getVideoById } from '@/lib/api/videos';
import { getFeatures } from '@/lib/features/server';
import { loadEditorFirstData } from '@/lib/studio/editor-first-data';
import { can } from '@/lib/studio/permissions';
import { studioPreviewSources } from '@/lib/studio/preview';
import { requireStudioPage } from '@/lib/studio/server';

interface Props {
  params: Promise<{ locale: string; channelId: string; videoId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function StudioVideoEditPage({ params, searchParams }: Props) {
  const { locale, channelId, videoId } = await params;
  const search = (await searchParams) ?? {};
  if (!isValidContentId(videoId)) notFound();
  const access = await requireStudioPage(channelId, ['content', 'videos', videoId, 'edit']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;

  const [video, auth] = await Promise.all([getVideoById(videoId, undefined, 'edit'), getServerAuthContext()]);
  // A video of another channel is the same as no video here
  if (!video || video.channelId !== channelId || !auth?.userId) notFound();

  // Suggest Shorts (wiki AUN-SHORTS-SUGGEST §9.1): hidden while off, and on Shorts, short, unready or live videos
  const canEditVideos = can(access.role, 'video.edit');
  const canSuggestShorts = access.features.shortsSuggest === true && canEditVideos && video.uploadStatus === 'ready' && !video.isLive && !isShortOrFlag(video as never) && (video.duration ?? 0) > SHORT_MAX_SECONDS;
  const features = await getFeatures(channelId);
  const canTranscribe = canSuggestShorts && canEditVideos && features.captionsTranscribe === true;

  // The edit view keeps stored metadata. The playback view supplies the signed sources for this session.
  const [titleStatus, playback, firstData] = await Promise.all([
    hasOnlyPlaceholderTitles(video.title, video.titleLocalized) ? captionTitleStatus(videoId) : null,
    !video.uploadStatus || video.uploadStatus === 'ready' ? getVideoById(videoId) : null,
    loadEditorFirstData(videoId, channelId, features),
  ]);

  return (
    <StudioVideoEditor
      locale={locale}
      channelId={channelId}
      userId={auth.userId}
      video={video}
      previewSources={studioPreviewSources(playback)}
      features={features}
      firstData={firstData}
      titleStatus={titleStatus?.ok ? titleStatus.data : undefined}
      canReprocess={can(access.role, 'video.upload')}
      canViewAnalytics={can(access.role, 'analytics.view')}
      canExtractShort={access.features.shortsExtract === true && can(access.role, 'video.edit') && can(access.role, 'video.upload')}
      canSuggestShorts={canSuggestShorts}
      canTranscribe={canTranscribe}
      openSuggestShorts={canSuggestShorts && search.suggestShorts === '1'}
    />
  );
}
