import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { isShortOrFlag } from '@al-ummah/shared-types';
import { StudioNoAccess } from '@/components/studio/StudioNoAccess';
import { ShortExtractor } from '@/components/studio/shorts/ShortExtractor';
import { getVideoById } from '@/lib/api/videos';
import { isValidContentId } from '@/lib/embed/params';
import { requireStudioPage } from '@/lib/studio/server';

interface Props {
  params: Promise<{ locale: string; channelId: string; videoId: string }>;
}

/**
 * Make a Short from part of this video (wiki AUN-SHORTS-EXTRACT §6). Unknown (404) while the
 * `shortsExtract` switch is off for the channel; editors and above who may upload only.
 */
export default async function StudioExtractShortPage({ params }: Props) {
  const { locale, channelId, videoId } = await params;
  if (!isValidContentId(videoId)) notFound();
  const access = await requireStudioPage(channelId, ['content', 'videos', videoId, 'extract-short']);
  if (!access) return <StudioNoAccess locale={locale} channelId={channelId} />;

  const video = await getVideoById(videoId, undefined, 'edit');
  // A video of another channel, a live stream or a Short is the same as no video here
  if (!video || video.channelId !== channelId || video.isLive || isShortOrFlag(video as never)) notFound();

  return (
    <Suspense>
      <ShortExtractor
        locale={locale}
        channelId={channelId}
        video={{
          id: video.id,
          title: video.title,
          videoUrl: video.videoUrl || undefined,
          poster: video.thumbnailUrl || undefined,
          width: video.width,
          height: video.height,
          duration: video.duration,
        }}
      />
    </Suspense>
  );
}
