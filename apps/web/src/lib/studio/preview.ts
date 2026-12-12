import { playbackList } from '@/lib/video/delivery';

/** Read the authorized playback view. An empty list means no provider can serve this video yet. */
export function studioPreviewSources(playback: Parameters<typeof playbackList>[0] | null) {
  if (!playback) return [];
  return playbackList(playback.sources ? { sources: playback.sources } : playback);
}
