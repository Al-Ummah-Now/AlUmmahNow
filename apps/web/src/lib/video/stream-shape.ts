/**
 * The shape of a stream before its player opens. The master playlist names the size of each rendition, so the page can
 * be laid out for a vertical stream at once and nothing under the player moves when the video arrives.
 */
import { logger } from '@/lib/logger-client';

/** The page does not wait longer than this: the player finds the shape itself later */
const LOOK_FOR_MS = 2_000;
// tenant-safe: the browser's own, kept by the stream's address, which is one brand's
const known = new Map<string, number>();

/** Width over height of the largest rendition a master playlist names; null when it names none. */
export function shapeInPlaylist(playlist: string): number | null {
  let best: { width: number; height: number } | null = null;
  for (const [, w, h] of playlist.matchAll(/RESOLUTION=(\d+)x(\d+)/g)) {
    const width = Number(w), height = Number(h);
    if (width > 0 && height > 0 && (!best || width * height > best.width * best.height)) best = { width, height };
  }
  return best && best.width / best.height;
}

/** Width over height of a stream that was read or has played. */
export const knownShape = (url: string): number | undefined => known.get(url);

export function rememberShape(url: string, ratio: number): void {
  known.set(url, ratio);
}

/** Reads a stream's shape, once it is on air. It never fails: without an answer the page goes on as for a wide video. */
export async function learnShape(url: string | null | undefined): Promise<void> {
  if (!url || known.has(url)) return;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(LOOK_FOR_MS) });
    const ratio = response.ok ? shapeInPlaylist(await response.text()) : null;
    if (ratio) rememberShape(url, ratio);
  } catch (error) {
    logger.debug('[stream-shape] The playlist was not read', { error: error instanceof Error ? error.message : String(error) });
  }
}
