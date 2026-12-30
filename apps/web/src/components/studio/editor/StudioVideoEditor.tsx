'use client';

import { useEffect, useState } from 'react';
import Link from '@/components/common/AppLink';
import { useQueryClient } from '@tanstack/react-query';
import { applySavedVideo } from '@/lib/studio/content-client';
import { listNavigation, listReturn, type ListReturn } from '@/lib/studio/list-return';
import { consumeCancelledTraverse } from '@/hooks/useLeaveGuard';
import { useRouter } from 'next/navigation';
import SaveToPlaylist from '@/components/SaveToPlaylist';
import VideoEdit from '@/components/videoEdit/index';
import type { CustomVideoPlayerProps } from '@/components/VideoPlayer';
import { StudioProcessingNotice } from './StudioProcessingNotice';
import { ShareKit } from '@/components/studio/social/ShareKit';
import { ShortSuggestionsDrawer } from '@/components/studio/shorts/ShortSuggestionsDrawer';
import { useLanguage } from '@/hooks/useLanguage';
import { isShortOrFlag, SHORT_EXTRACT_MIN_SECONDS, type CaptionTitleStatus, type UserFeatures } from '@al-ummah/shared-types';
import type { EditorFirstData } from '@/lib/studio/editor-first-data';
import type { VideoObject } from '@/interfaces';

interface Props {
  locale: string;
  channelId: string;
  userId: string;
  video: VideoObject;
  previewSources: CustomVideoPlayerProps['sources'];
  canViewAnalytics: boolean;
  canReprocess?: boolean;
  /** Make a Short (wiki AUN-SHORTS-EXTRACT): the switch is on and the role may edit and upload */
  canExtractShort?: boolean;
  /**
   * Suggest Shorts (wiki AUN-SHORTS-SUGGEST): the switch is on, the role may edit videos and this
   * video can be suggested from (ready, not live, longer than a Short). Off: nothing is rendered.
   */
  canSuggestShorts?: boolean;
  /** The role may transcribe here (captionsTranscribe): the panel's no-subtitles notice says so */
  canTranscribe?: boolean;
  /** Open the Suggest Shorts panel on arrival (`?suggestShorts=1` from Content → Short suggestions) */
  openSuggestShorts?: boolean;
  titleStatus: CaptionTitleStatus | undefined;
  /** What is on for this channel, as the server has it */
  features?: UserFeatures;
  firstData?: EditorFirstData;
}

/** The video editor inside Studio (spec §4.5). */
export function StudioVideoEditor({ locale, channelId, userId, video, previewSources, canViewAnalytics, canReprocess = false, canExtractShort = false, canSuggestShorts = false, canTranscribe = false, openSuggestShorts = false, titleStatus, features, firstData }: Props) {
  const { t } = useLanguage();
  const text = t.studio.editor;
  const router = useRouter();
  const queryClient = useQueryClient();
  const listBase = `/${locale}/studio/${encodeURIComponent(channelId)}/content/videos`;
  // Back returns to the list as it was (status, filters, sort, scroll), from cache
  const [back, setBack] = useState<ListReturn | null>(null);
  useEffect(() => {
    setBack(listReturn(channelId, window.location.pathname));
  }, [channelId]);
  const list = back?.url ?? listBase;
  useEffect(() => {
    router.prefetch(list);
  }, [router, list]);
  const backToList = () => {
    if (!back?.cameFromList) {
      router.push(list);
      return;
    }
    const navigation = listNavigation();
    if (!navigation) {
      router.back();
      return;
    }
    if (!back.navigationKey || consumeCancelledTraverse(navigation.currentEntry?.key)) {
      router.replace(list);
      return;
    }
    // Name the exact list entry when no traverse was cancelled on this page.
    void navigation.traverseTo(back.navigationKey).finished.catch(() => router.replace(list));
  };
  const onSaved = (updated: VideoObject) => {
    applySavedVideo(queryClient, channelId, updated as never);
    backToList();
  };

  return (
    <div data-testid="studio-video-editor">
      <VideoEdit
        key={video.id}
        video={video}
        userId={userId}
        channelId={channelId}
        onSave={onSaved}
        onCancel={backToList}
        studio={{
          titleStatus,
          features,
          firstData,
          previewSources,
          processingNotice: (video.studioStatus === 'failed' || video.studioStatus === 'processing') && (
            <StudioProcessingNotice channelId={channelId} locale={locale} video={video} canReprocess={canReprocess} />
          ),
          playlistAction: <SaveToPlaylist videoId={video.id} channelId={channelId} actionLabel={t.studio.videos.bulk.addToPlaylist} />,
          onReviewChange: (ready) => applySavedVideo(queryClient, channelId, { id: video.id, captionTitleReady: ready }),
        }}
      >
        {(!video.uploadStatus || video.uploadStatus === 'ready') && !video.isLive && (
          <Link href={`${listBase}/${encodeURIComponent(video.id)}/titles`} className="mb-4 me-4 inline-flex min-h-11 items-center text-sm font-medium text-foreground hover:underline">
            {t.studio.timeline.open}
          </Link>
        )}
        {canExtractShort && video.uploadStatus === 'ready' && !video.isLive && !isShortOrFlag(video as never) && !((video.duration ?? Infinity) < SHORT_EXTRACT_MIN_SECONDS) && (
          <Link
            href={`${listBase}/${encodeURIComponent(video.id)}/extract-short`}
            data-testid="studio-extract-short-link"
            className="mb-4 me-4 inline-flex min-h-11 items-center text-sm font-medium text-foreground hover:underline"
          >
            {t.studio.shorts.open}
          </Link>
        )}
        {canSuggestShorts && (
          <ShortSuggestionsDrawer
            locale={locale}
            channelId={channelId}
            videoId={video.id}
            canExtractShort={canExtractShort}
            canTranscribe={canTranscribe}
            defaultOpen={openSuggestShorts}
          />
        )}
        {canViewAnalytics && (
          <Link href={`${listBase}/${encodeURIComponent(video.id)}/analytics`} className="mb-4 inline-flex min-h-11 items-center text-sm text-muted-foreground hover:text-foreground">
            {text.analytics}
          </Link>
        )}
        <ShareKit channelId={channelId} videoId={video.id} />
      </VideoEdit>
    </div>
  );
}
