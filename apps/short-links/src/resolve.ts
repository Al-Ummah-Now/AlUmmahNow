/**
 * Where a short link goes (wiki AUN-SHORT-LINKS). Each id is looked up through the public videos API
 * as an anonymous visitor, so a deleted, private or unknown item is "not found" and the Worker never
 * learns (or shows) anything a signed-out visitor could not see. Lookups are cached at the edge.
 */
import {
  keptShortLinkParams,
  shortLinkLang,
  type ShortLinkClickType,
  type ShortLinkTarget,
} from '@al-ummah/shared-types';

export interface ResolveEnv {
  /** The videos site, e.g. https://videos.alummahnow.net */
  SITE_ORIGIN: string;
  /** The www home, e.g. https://www.alummahnow.net */
  WWW_ORIGIN: string;
  /** The public videos API, e.g. https://videos.api.alummahnow.net */
  API_ORIGIN: string;
  /** 'shorts' once the site has /shorts/<id> (D-SEO-10); otherwise Shorts open on /video/<id> */
  SHORTS_PATH?: string;
}

/** What the lookup found: the site path of the page (no locale), or null (not found). */
export interface Lookup {
  path: string | null;
  type: ShortLinkClickType;
  duplicatePermanent?: boolean;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The origin without trailing slashes (a loop, not a regex: no backtracking on long inputs). */
export function trim(origin: string): string {
  let end = origin.length;
  while (end > 0 && origin.charCodeAt(end - 1) === 47) end -= 1;
  return origin.slice(0, end);
}

async function apiJson(env: ResolveEnv, fetchImpl: FetchLike, path: string): Promise<Record<string, unknown> | null> {
  const res = await fetchImpl(`${trim(env.API_ORIGIN)}${path}`, { headers: { Accept: 'application/json' } });
  // 404 (not found, private, deleted) and 410 (purged) are "not found"; anything else is a failure
  if (res.status === 404 || res.status === 410 || res.status === 400) return null;
  if (!res.ok) throw new Error(`lookup ${path.split('/').slice(0, 3).join('/')} answered ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>;
  // Some endpoints wrap the object ({ success, result } / { data })
  const inner = (body.result ?? body.data) as Record<string, unknown> | undefined;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : body;
}

const enc = encodeURIComponent;

/** Looks the target up and returns the page path on the videos site (or www for home). */
export async function lookupDuplicateAlias(target: ShortLinkTarget, env: ResolveEnv, fetchImpl: FetchLike): Promise<Lookup | null> {
  if (target.kind !== 'video' && target.kind !== 'short') return null;
  const alias = await apiJson(env, fetchImpl, `/api/v1/duplicates/resolve/${enc(target.id)}`);
  if (!alias || typeof alias.targetId !== 'string' || typeof alias.permanent !== 'boolean') return null;
  if (alias.format !== 'short' && alias.format !== 'video') return null;
  const route = alias.format === 'short' && env.SHORTS_PATH === 'shorts' ? 'shorts' : 'video';
  return { path: `/${route}/${enc(alias.targetId)}`, type: alias.format, duplicatePermanent: alias.permanent };
}

export async function lookupTarget(target: ShortLinkTarget, env: ResolveEnv, fetchImpl: FetchLike): Promise<Lookup> {
  const shortsPath = env.SHORTS_PATH === 'shorts' ? 'shorts' : 'video';
  switch (target.kind) {
    case 'home':
      return { path: '/', type: 'home' };
    case 'video':
    case 'short': {
      const video = await apiJson(env, fetchImpl, `/api/videos/${enc(target.id)}`);
      if (!video) return { path: null, type: target.kind };
      const short = video.isShort === true;
      return { path: `/${short ? shortsPath : 'video'}/${enc(target.id)}`, type: short ? 'short' : 'video' };
    }
    case 'channel': {
      const channel = await apiJson(env, fetchImpl, `/api/channels/${enc(target.id)}`);
      // Straight to the @handle page when it has one: /channels/<id> answers 308 to it, one more hop
      // for link-preview crawlers (WhatsApp, X, Telegram) on every share
      const handle = typeof channel?.handle === 'string' ? channel.handle.replace(/^@/, '') : '';
      return { path: channel ? (handle ? `/@${enc(handle)}` : `/channels/${enc(target.id)}`) : null, type: 'channel' };
    }
    case 'handle': {
      const channel = await apiJson(env, fetchImpl, `/api/channels/by-handle/${enc(target.handle)}`);
      const handle = typeof channel?.handle === 'string' && channel.handle ? channel.handle : target.handle;
      return { path: channel ? `/@${enc(handle.replace(/^@/, ''))}` : null, type: 'channel' };
    }
    case 'playlist': {
      const playlist = await apiJson(env, fetchImpl, `/api/playlists/${enc(target.id)}`);
      return { path: playlist ? `/playlist/${enc(target.id)}` : null, type: 'playlist' };
    }
    case 'live': {
      const stream = await apiJson(env, fetchImpl, `/api/live-streams/${enc(target.id)}`);
      const hidden = stream && (stream.isPrivate === true || stream.isHidden === true || stream.isDeleted === true);
      return { path: stream && !hidden ? `/live/${enc(target.id)}` : null, type: 'live' };
    }
    case 'post': {
      // The post's own page (/post/<id>): its link preview is the post (text, picture). It used to be
      // its channel's Community tab, whose preview was the channel's, three redirects away.
      const post = await apiJson(env, fetchImpl, `/api/community/posts/${enc(target.id)}`);
      return { path: post && typeof post.id === 'string' ? `/post/${enc(target.id)}` : null, type: 'post' };
    }
  }
}

/**
 * The full redirect URL: the site's page with the language (only when the link asks for one with
 * ?lang=; otherwise the site's own default applies) and the kept query parameters.
 *
 * `crawler`: a link previewer (WhatsApp, X, Telegram...) fetching a link without ?lang= goes
 * straight to the English page. It has no language cookie, so the site would send it to /en anyway,
 * one more redirect for a crawler that gives up after a few seconds. People keep the site's choice
 * (their language cookie is on the site, not here).
 */
export function redirectUrl(lookup: Lookup & { path: string }, requestUrl: URL, env: ResolveEnv, crawler = false): string {
  const lang = shortLinkLang(requestUrl.searchParams) ?? (crawler && lookup.type !== 'home' ? 'en' : null);
  const origin = trim(lookup.type === 'home' ? env.WWW_ORIGIN : env.SITE_ORIGIN);
  const [pathAndQuery, hash] = lookup.path.split('#') as [string, string | undefined];
  const [path, query] = pathAndQuery.split('?') as [string, string | undefined];
  const localized = lang ? `/${lang}${path === '/' ? '/' : path}` : path;
  const url = new URL(`${origin}${localized}`);
  if (query) for (const [k, v] of new URLSearchParams(query)) url.searchParams.set(k, v);
  for (const [k, v] of keptShortLinkParams(requestUrl.searchParams)) url.searchParams.set(k, v);
  if (hash) url.hash = hash;
  return url.toString();
}
