'use client';

import { formatNumber } from '@al-ummah/shared-types';
import { useEffect, useState } from 'react';
import Link from '@/components/common/AppLink';
import { Loader2, VideoOff } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { fetchVideoById, getVideoUploadStatusApi } from '@/lib/api/videos';
import { hasPlayableSource, isVideoProcessing, startsPortrait, type PlayerOptions } from '@/components/VideoPagePlayer/interface';
import { logger } from '@/lib/logger-client';

/** How often the page checks again while the video is processing */
export const PROCESSING_POLL_MS = 15_000;

interface Props {
  video: PlayerOptions;
  /** The signed-in viewer uploaded this video (sees progress and the re-upload link) */
  isOwner: boolean;
  /** Called with the fresh details once the video can play */
  onReady: (video: PlayerOptions) => void;
}

/**
 * Shown on the watch/shorts page instead of the player while a video is still
 * uploading or processing ("Processing, ready soon"), when processing failed,
 * or when no playable stream URL is available. Never a raw player error: the
 * player is not loaded at all. Checks again every 15 s while processing and
 * swaps in the player as soon as the video is ready.
 */
export function VideoProcessingState({ video, isOwner, onReady }: Props) {
  const { t, lang, isRTL } = useLanguage();
  const [progress, setProgress] = useState<number | null>(null);
  const [posterOk, setPosterOk] = useState(!!video.poster);
  // Flagged by processing while not ready (stalled, needs re-upload): it failed, nothing more is coming
  const failed = video.uploadStatus === 'failed' || (video.uploadStatus !== 'ready' && !!video.processingIssueKind);
  const unavailable = !failed && !isVideoProcessing(video) && !hasPlayableSource(video);
  const stopped = failed || unavailable;
  const portrait = startsPortrait(video);

  useEffect(() => {
    if (stopped) return;
    let cancelled = false;
    const check = async () => {
      try {
        if (isOwner && video.channelId) {
          // The owner's status endpoint also moves the record to ready when Bunny is done
          const status = await getVideoUploadStatusApi(video.id, { channelId: video.channelId });
          if (!cancelled && status?.result) setProgress(Math.round(status.result.encodingStatus?.encodingProgress ?? status.result.progress));
        }
        const fresh = await fetchVideoById(video.id);
        if (!cancelled && fresh && !isVideoProcessing(fresh)) {
          logger.debug('[VideoProcessingState] Video finished processing', { videoId: video.id, status: fresh.uploadStatus });
          onReady(fresh);
        }
      } catch (error) {
        logger.warn('[VideoProcessingState] Status check failed; trying again', { videoId: video.id, error });
      }
    };
    const timer = setInterval(check, PROCESSING_POLL_MS);
    if (isOwner) void check();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [video.id, video.channelId, isOwner, stopped, onReady]);

  const audioOnlyOwner = failed && isOwner && video.processingIssueCode === 'audio_only';
  const title = audioOnlyOwner
    ? t.video.processingAudioOnlyTitle
    : failed
      ? t.video.processingFailedTitle
      : unavailable
        ? (t.video.videoUnavailableTitle ?? t.video.processingFailedTitle)
        : t.video.processingTitle;
  const description = audioOnlyOwner
    ? t.video.processingAudioOnlyOwnerDescription
    : failed
      ? isOwner
        ? t.video.processingFailedOwnerDescription
        : t.video.processingFailedDescription
      : unavailable
        ? (t.video.videoUnavailableDescription ?? t.video.processingFailedDescription)
        : t.video.processingDescription;

  return (
    <div
      className="wsk-player relative w-full aspect-video min-h-[230px] sm:min-h-0 overflow-hidden rounded-xl border border-border bg-muted"
      data-testid="video-processing-state"
      data-status={unavailable ? 'unavailable' : (video.uploadStatus ?? 'processing')}
      data-portrait={portrait || undefined}
      dir={isRTL ? 'rtl' : 'ltr'}
    >
      {posterOk && video.poster && (
        // The thumbnail may not exist until Bunny finishes: hide it on error and keep the placeholder
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={video.poster}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 h-full w-full object-cover opacity-40 blur-sm"
          onError={() => setPosterOk(false)}
          data-testid="video-processing-poster"
        />
      )}
      {/* Shorts put their up/down buttons over the frame's end edge: keep the text clear of them */}
      <div
        className={`absolute inset-0 flex flex-col items-center justify-center gap-2 sm:gap-3 p-4 sm:p-6 text-center text-card-foreground bg-card/95 ${portrait ? 'px-16 sm:px-16' : ''}`}
      >
        {stopped ? (
          <VideoOff className="h-9 w-9 sm:h-12 sm:w-12 shrink-0 text-destructive" aria-hidden="true" />
        ) : (
          <Loader2 className="h-9 w-9 sm:h-12 sm:w-12 shrink-0 text-brand animate-spin motion-reduce:animate-none" aria-hidden="true" />
        )}
        <h2 className="text-lg sm:text-xl font-semibold" role="status" aria-live="polite">
          {title}
        </h2>
        <p className="max-w-md text-sm text-card-foreground">{description}</p>
        {!stopped && progress !== null && progress > 0 && progress < 100 && (
          <p className="text-sm font-medium" data-testid="video-processing-progress" data-progress={progress}>
            {t.video.processingProgress.replace('{progress}', formatNumber(lang, progress))}
          </p>
        )}
        {failed && isOwner && (
          <Link
            href={`/${lang}/upload`}
            className="mt-2 rounded-full bg-brand px-4 py-2 text-sm font-semibold text-on-brand hover:bg-brand-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="video-processing-reupload"
          >
            {t.video.processingReupload}
          </Link>
        )}
      </div>
    </div>
  );
}
