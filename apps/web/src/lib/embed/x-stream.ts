/**
 * X's stable MP4 for a video: `/media/v/<videoId>.mp4` on our own domain, the `twitter:player:stream`
 * of the `?card=player` page when the video has no public R2 MP4 (`contentUrl`). X caches cards for
 * days, so the URL never expires: each request asks api-videos `GET /api/videos/<id>/x-stream`,
 * which answers a 302 to the R2 MP4 or to a freshly signed Bunny MP4 (short cache), or a 404 (not
 * public, or no MP4 yet: api-videos then queues the remux). The route forwards that answer.
 */

import { isValidContentId } from './params';
import { isBrandSiteHost } from '@al-ummah/tenancy';
import { pageBrand } from '@/lib/brand';

const FILE = /^([A-Za-z0-9_-]{1,128})\.mp4$/;
export const X_STREAM_NOT_FOUND_MAX_AGE = 60;

export function parseXStreamFile(file: string | undefined): string | null {
  const m = typeof file === 'string' ? FILE.exec(file) : null;
  return m && isValidContentId(m[1]) ? m[1] : null;
}

/** Absolute URL of the stable MP4 on `origin` (the site's, never a signed CDN URL) */
export function xStreamUrl(origin: string, videoId: string): string {
  return `${origin.replace(/\/+$/, '')}/media/v/${encodeURIComponent(videoId)}.mp4`;
}

/**
 * Where the stable URL may redirect: an MP4 on Bunny's CDN or our own hosts (R2's public domain), over
 * https; plain http only on loopback (local stacks). The API's answer is ours, but this route never
 * becomes an open redirect.
 */
export function isAllowedStreamTarget(location: string | null): location is string {
  if (!location) return false;
  try {
    const u = new URL(location);
    if (u.username || u.password || !/\.mp4$/i.test(u.pathname)) return false;
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'http:') return host === 'localhost' || /^127\./.test(host);
    if (u.protocol !== 'https:' || u.port) return false;
    return host.endsWith('.b-cdn.net') || isBrandSiteHost(pageBrand(), host);
  } catch {
    return false;
  }
}
