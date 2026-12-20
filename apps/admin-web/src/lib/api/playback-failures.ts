/** Server pages: playback failures by video id; null for a video whose failures could not be read. Never throws. */
import type { PlaybackFailuresView } from '@/components/media/PlaybackFailures';
import { logger } from '@/lib/logger';
import { getPlaybackFailures } from './admin';

export async function tryPlaybackFailures(videoId: string): Promise<PlaybackFailuresView | null> {
  try {
    const result = await getPlaybackFailures(videoId);
    if (result.ok) return result.data;
    logger.warn('[playback-failures] Not available', { videoId, status: result.status });
  } catch (error) {
    logger.warn('[playback-failures] Not available', { videoId, error: error instanceof Error ? error.message : String(error) });
  }
  return null;
}

/** Several videos at once (an Errors page of items), read in parallel */
export async function playbackFailuresById(ids: string[]): Promise<Record<string, PlaybackFailuresView | null>> {
  const unique = [...new Set(ids)];
  const views = await Promise.all(unique.map((id) => tryPlaybackFailures(id)));
  return Object.fromEntries(unique.map((id, i) => [id, views[i] ?? null]));
}
