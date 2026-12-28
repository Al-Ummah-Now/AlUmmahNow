/**
 * Embed route matching shared by the middleware and the root layout.
 */

/** Set by the middleware (and only by it) on requests for embed frames. */
export const EMBED_REQUEST_HEADER = 'x-aun-embed';

/** Embed frames: /embed/v/{id}, /embed/p/{id}, /embed/comments/{id}. Static files under /embed/ are not frames. */
export function isEmbedPath(pathname: string): boolean {
  return /^\/embed\/(v|p|comments)\/[^/]+\/?$/.test(pathname);
}

export function isOEmbedPath(pathname: string): boolean {
  return pathname === '/oembed' || pathname === '/oembed/';
}

/** Stable share images: /thumb/<videoId>.jpg (lib/embed/share-image.ts) and the 1200x630 cards /og/<kind>/<id>.jpg (lib/share-card) */
export function isShareImagePath(pathname: string): boolean {
  return /^\/thumb\/[^/]+\.jpg$/.test(pathname) || /^\/og\/[vci]\/[^/]+\.jpg$/.test(pathname);
}

/** X's stable MP4 for a video, /media/v/<videoId>.mp4 (app/media/v/[file], lib/embed/x-stream.ts): no locale redirect */
export function isXStreamPath(pathname: string): boolean {
  return /^\/media\/v\/[A-Za-z0-9_-]{1,128}\.mp4$/.test(pathname);
}

/** Channel RSS feeds for scheduler tools (app/feeds, wiki AUN-SOCIAL): no locale redirect */
export function isFeedPath(pathname: string): boolean {
  return /^\/feeds\/[A-Za-z0-9_-]+\/[a-z]+\.xml$/.test(pathname);
}

/**
 * Studio downloads (app/studio-download) bypass the locale redirect.
 */
export function isStudioDownloadPath(pathname: string): boolean {
  return (
    /^\/studio-download\/clip\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.mp4$/.test(pathname) ||
    /^\/studio-download\/captions\/[A-Za-z0-9_-]+\/(?:cv_[0-9A-Z]{26}\/[A-Za-z0-9-]+\.(?:vtt|srt)|import\/[A-Za-z0-9-]+\.(?:vtt|srt|sbv))$/.test(pathname) ||
    /^\/studio-download\/export\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(pathname)
  );
}
