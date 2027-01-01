'use client';

import { useCallback, useEffect, useState } from 'react';
import type { VideoInfo } from '@/interfaces';
import { fetchRelatedVideos } from '@/lib/api/videos';
import { logger } from '@/lib/logger-client';
import { reportError } from '@/lib/errors/reporter';

/**
 * Where the watch page's related shelf is (#1552):
 * - loading: requested, no answer yet (skeleton)
 * - failed: no source could be reached; the viewer can try again
 * - empty: the API answered with nothing related; the shelf is hidden, never an error
 * - loaded: videos to list
 */
export type RelatedShelfStatus = 'loading' | 'failed' | 'empty' | 'loaded';

export interface RelatedVideosState {
  videos: VideoInfo[];
  status: RelatedShelfStatus;
  /** Request the shelf again (the failed state's "Try again"). */
  retry: () => void;
}

/** What Next's client throws when a Server Action answered with something that is not a Flight response (a gateway page, a bot's reply). */
const NON_FLIGHT_RESPONSE = 'An unexpected response was received from the server.';
const isNonFlightResponse = (error: unknown) => error instanceof Error && error.message === NON_FLIGHT_RESPONSE;

/**
 * The related videos of `videoId`, requested when the video changes or the viewer retries. The
 * shelf belongs to the video, so it is not requested again when the auth state settles.
 */
export function useRelatedVideos(videoId: string, enabled = true): RelatedVideosState {
  const [videos, setVideos] = useState<VideoInfo[]>([]);
  const [status, setStatus] = useState<RelatedShelfStatus>('loading');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    // The Shorts player has no shelf
    if (!enabled) return undefined;
    let cancelled = false;
    setVideos([]);
    setStatus('loading');
    // A non-Flight response is usually a transient gateway page: ask once more before showing the failure
    fetchRelatedVideos(videoId)
      .catch((error: unknown) => {
        if (!isNonFlightResponse(error)) throw error;
        return fetchRelatedVideos(videoId);
      })
      .then(
      (list) => {
        if (cancelled) return;
        setVideos(list);
        setStatus(list.length > 0 ? 'loaded' : 'empty');
        // An empty answer is normal (a channel's only video, a new site), not a problem to report
        if (list.length === 0) logger.debug('[useRelatedVideos] No related videos', { videoId });
      },
      (error: unknown) => {
        if (cancelled) return;
        // Still not a Flight response after the retry: a gateway or a crawler, not a fault of ours to chase.
        // The viewer still gets "Try again", and the Errors page is left alone.
        if (isNonFlightResponse(error)) {
          logger.warn('[useRelatedVideos] Server action answered with a non-Flight response', { videoId, attempt });
          setStatus('failed');
          return;
        }
        // The viewer sees this failure ("couldn't load… Try again"), so it reaches the Errors page
        reportError(error, { shown: true, extra: { step: 'related-videos', videoId, attempt } });
        setStatus('failed');
      },
    );
    return () => {
      cancelled = true;
    };
    // attempt is the retry trigger
  }, [videoId, attempt, enabled]);

  return { videos, status, retry };
}
