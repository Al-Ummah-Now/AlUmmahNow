/**
 * The address the "Open in app" button gives Android. Only the pages the viewer app has a screen for (AlUmmahNowAndroid
 * viewer-mobile AndroidManifest.xml and core-bridge AppLinkParser): a channel by its @handle, not by its id.
 */
import { handleRewritePath } from '@/lib/channel-url';
import { isValidContentId } from '@/lib/embed/params';
import type { OpenInApp } from './eligible';

export type OpenInAppTarget =
  | { kind: 'video' | 'short' | 'live' | 'playlist' | 'post'; id: string }
  | { kind: 'channel'; handle: string };

const SEGMENT = { video: 'video', short: 'shorts', live: 'live', playlist: 'playlist', post: 'post' } as const;

/** The longest start time the app takes (AppLinkParser: a day) */
const MAX_START_SECONDS = 86_400;

/** The page's path, or null for an id or handle that is not one. */
export function appPath(target: OpenInAppTarget, lang: 'en' | 'ar'): string | null {
  if (target.kind === 'channel') {
    const path = `/${lang}/@${target.handle}`;
    return handleRewritePath(path) ? path : null;
  }
  return isValidContentId(target.id) ? `/${lang}/${SEGMENT[target.kind]}/${target.id}` : null;
}

/**
 * An `intent:` address (developer.chrome.com/docs/android/intents): the app opens the page, and a phone without the app
 * goes to its Google Play page. `seconds` is for a video only: the app starts a Short at its beginning.
 */
export function openInAppHref(app: OpenInApp, target: OpenInAppTarget, lang: 'en' | 'ar', seconds?: number | null): string | null {
  const path = appPath(target, lang);
  if (!path) return null;
  const start = target.kind === 'video' ? Math.floor(seconds ?? 0) : 0;
  const query = start >= 1 && start <= MAX_START_SECONDS ? `?t=${start}` : '';
  return `intent://${app.webHost}${path}${query}#Intent;scheme=https;package=${app.packageName};S.browser_fallback_url=${encodeURIComponent(app.storeUrl[lang])};end`;
}
