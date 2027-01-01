import { handleRewritePath } from '@/lib/channel-url';
import { appPath, type OpenInAppTarget } from '@/lib/open-in-app/address';

export const KINDS = ['video', 'short', 'live', 'playlist', 'post', 'channel'] as const;
export type Kind = (typeof KINDS)[number];

/** What a link's path looks like, for the field's example */
export const EXAMPLE: Record<Kind, string> = { video: '/en/video/…', short: '/en/shorts/…', live: '/en/live/…', playlist: '/en/playlist/…', post: '/en/post/…', channel: '/en/@…' };

/** The page a pasted link names, or null unless it is a page of that kind on `webHost` itself. */
export function linkTarget(kind: Kind, link: string, webHost: string): OpenInAppTarget | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (url.origin !== `https://${webHost}` || url.username || url.password) return null;
  if (kind === 'channel') {
    const handle = handleRewritePath(url.pathname)?.handle;
    return handle ? { kind, handle } : null;
  }
  const path = url.pathname.replace(/\/$/, '');
  const target: OpenInAppTarget = { kind, id: path.slice(path.lastIndexOf('/') + 1) };
  return path === appPath(target, 'en') || path === appPath(target, 'ar') ? target : null;
}

const LOCAL = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

/** QA, previews and a developer's machine. Production and stage (the live site's data) have no such page, nor has a Worker that does not say what it is. */
export function testPageAllowed(environment: string | undefined, host: string | null): boolean {
  return environment ? ['qa', 'preview', 'development'].includes(environment) : LOCAL.test(host ?? '');
}
