/**
 * X's stable MP4: GET|HEAD /media/v/<videoId>.mp4 (lib/embed/x-stream.ts, docs/embeds/README.md).
 *
 * Forwards api-videos `GET /api/videos/<id>/x-stream`: its 302 (to the public R2 MP4 or a freshly
 * signed Bunny MP4) with its short Cache-Control, else a 404 cached for a minute. The bytes never
 * pass through this Worker; R2 and Bunny serve the ranges X's players ask for.
 */

import { logger } from '@/lib/logger-server';
import { isAllowedStreamTarget, parseXStreamFile, X_STREAM_NOT_FOUND_MAX_AGE } from '@/lib/embed/x-stream';

function apiBase(): string {
  return (process.env.API_URL || process.env.NEXT_PUBLIC_API_URL || '').replace(/\/+$/, '');
}

function notFound(maxAge = X_STREAM_NOT_FOUND_MAX_AGE): Response {
  return new Response('Not found', {
    status: 404,
    headers: { 'Cache-Control': `public, max-age=${maxAge}`, 'X-Content-Type-Options': 'nosniff' },
  });
}

export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }): Promise<Response> {
  const videoId = parseXStreamFile((await params).file);
  if (!videoId) return notFound();
  const base = apiBase();
  if (!base) {
    logger.error('[x-stream] API_URL is not configured');
    return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  let res: Response;
  try {
    res = await fetch(`${base}/api/videos/${encodeURIComponent(videoId)}/x-stream`, {
      redirect: 'manual',
      cache: 'no-store',
      credentials: 'omit',
    });
  } catch (error) {
    logger.error('[x-stream] API request error', { videoId, error: error instanceof Error ? error.message : String(error) });
    return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  const cacheControl = res.headers.get('cache-control') || `public, max-age=${X_STREAM_NOT_FOUND_MAX_AGE}`;
  if (res.status === 302 || res.status === 301 || res.status === 307 || res.status === 308) {
    const location = res.headers.get('location');
    if (!isAllowedStreamTarget(location)) {
      logger.error('[x-stream] API redirected to an unexpected target', { videoId, status: res.status });
      return notFound();
    }
    return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': cacheControl } });
  }
  if (res.status === 404) return new Response('Not found', { status: 404, headers: { 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' } });
  logger.warn('[x-stream] API request failed', { videoId, status: res.status });
  return new Response('Unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } });
}

export const HEAD = GET;
