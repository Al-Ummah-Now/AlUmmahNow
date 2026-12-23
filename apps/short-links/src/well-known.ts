/**
 * Domain association files on the short-link host (`alummahnow.link` / `stage.` / `qa.`, E22-D8):
 *
 *   /.well-known/apple-app-site-association   Universal Links + App Clips (`appclips`)
 *   /apple-app-site-association               Legacy Apple CDN path
 *   /.well-known/assetlinks.json              Android App Links
 *
 * Content comes from `admin-api` `/public/mobile-apps/short-links/<file>`, which answers 404 until
 * Team ID / SHA-256 fingerprints are configured in Videos Admin → Settings → Mobile apps.
 * Cached 60 s per isolate. The last good answer is kept for a week, in the isolate and in the edge
 * cache, so an isolate started while admin-api is failing still has it (Android's verifier reads a
 * 503 as "not this app's site"). The edge cache is per data centre: one that never served the file
 * has nothing to fall back on. A real answer from admin-api, 404 included, always replaces the kept one.
 */
import { tenantCacheKey, tenantMap } from '@al-ummah/shared-types';
import { logger } from './logger';

export const AASA_PATH = '/.well-known/apple-app-site-association';
export const LEGACY_AASA_PATH = '/apple-app-site-association';
export const ASSET_LINKS_PATH = '/.well-known/assetlinks.json';

const FRESH_MS = 60_000;
const LAST_GOOD_MS = 7 * 24 * 60 * 60_000;
const MAX_BYTES = 128 * 1024;

type AssociationFile = 'apple-app-site-association' | 'assetlinks.json';

interface Kept {
  status: 200 | 404;
  body: string;
  at: number;
}

const kept = tenantMap<string, Kept>();

export function resetShortLinksWellKnownCache(): void {
  kept.clear();
}

function fileFor(pathname: string): AssociationFile | null {
  if (pathname === AASA_PATH || pathname === LEGACY_AASA_PATH) return 'apple-app-site-association';
  if (pathname === ASSET_LINKS_PATH) return 'assetlinks.json';
  return null;
}

export interface WellKnownEnv {
  ADMIN_API_ORIGIN?: string;
  ERRORS_INGEST_URL?: string;
}

type EdgeCache = Pick<Cache, 'match' | 'put'>;

/** The edge cache and the request's waitUntil; without them only the isolate keeps the last good answer. */
export interface WellKnownKeep {
  cache?: EdgeCache | null;
  waitUntil?: (promise: Promise<unknown>) => void;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'public, max-age=300',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Access-Control-Allow-Origin': '*',
};

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function resolveAdminApiOrigin(env: WellKnownEnv): string | null {
  const explicit = stripTrailingSlashes((env.ADMIN_API_ORIGIN ?? '').trim());
  if (explicit) return explicit;
  if (env.ERRORS_INGEST_URL) {
    try {
      return new URL(env.ERRORS_INGEST_URL).origin;
    } catch {
      return null;
    }
  }
  return null;
}

function validBody(file: AssociationFile, body: string): boolean {
  if (!body || body.length > MAX_BYTES) return false;
  try {
    const parsed: unknown = JSON.parse(body);
    return file === 'assetlinks.json'
      ? Array.isArray(parsed) && parsed.length > 0
      : Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** Where the last good answer is kept across isolates: apart per brand, admin-api and file. */
function edgeKey(adminOrigin: string, file: AssociationFile): string {
  return tenantCacheKey(`https://short-links.cache/well-known/${encodeURIComponent(adminOrigin)}/${file}`);
}

/** The edge cache's last good answer, checked again as if it had just come from admin-api. */
async function edgeLastGood(cache: EdgeCache, key: string, file: AssociationFile): Promise<Kept | null> {
  try {
    const item = (await (await cache.match(key))?.json()) as Partial<Kept> | undefined;
    if (typeof item?.at !== 'number') return null;
    if (item.status === 404) return { status: 404, body: '', at: item.at };
    return item.status === 200 && typeof item.body === 'string' && validBody(file, item.body) ? { status: 200, body: item.body, at: item.at } : null;
  } catch (error) {
    logger.debug('[ShortLinks] association file cache read failed', { file, error });
    return null;
  }
}

function toResponse(method: string, item: Kept): Response {
  if (item.status === 404) {
    return new Response(method === 'HEAD' ? null : JSON.stringify({ error: 'not_configured' }), {
      status: 404,
      headers: { ...HEADERS, 'Cache-Control': 'public, max-age=60' },
    });
  }
  return new Response(method === 'HEAD' ? null : item.body, { status: 200, headers: HEADERS });
}

export async function shortLinksWellKnownResponse(
  request: Request,
  env: WellKnownEnv,
  fetchImpl: FetchLike,
  now = Date.now(),
  { cache, waitUntil }: WellKnownKeep = {},
): Promise<Response | null> {
  const file = fileFor(new URL(request.url).pathname);
  if (!file) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...HEADERS, Allow: 'GET, HEAD' } });
  }

  const adminOrigin = resolveAdminApiOrigin(env);
  const cacheKey = `${adminOrigin ?? 'none'}:${file}`;
  const hit = kept.get(cacheKey);
  if (hit && now - hit.at < FRESH_MS) return toResponse(request.method, hit);

  let fresh: Kept | null = null;
  let failure: unknown = null;
  if (!adminOrigin) {
    fresh = { status: 404, body: '', at: now };
  } else {
    try {
      const upstream = await fetchImpl(`${adminOrigin}/public/mobile-apps/short-links/${file}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3_000),
      });
      if (upstream.status === 404) {
        fresh = { status: 404, body: '', at: now };
      } else if (upstream.ok) {
        const body = await upstream.text();
        if (validBody(file, body)) fresh = { status: 200, body, at: now };
        else failure = 'invalid_body';
      } else {
        failure = `status_${upstream.status}`;
      }
    } catch (error) {
      failure = error;
    }
  }

  if (fresh) {
    kept.set(cacheKey, fresh);
    if (cache && adminOrigin) {
      const stored = Response.json(fresh, { headers: { 'Cache-Control': `public, max-age=${LAST_GOOD_MS / 1000}` } });
      const put = cache.put(edgeKey(adminOrigin, file), stored).catch((error: unknown) => logger.debug('[ShortLinks] association file not kept at the edge', { file, error }));
      if (waitUntil) waitUntil(put);
      else await put;
    }
    return toResponse(request.method, fresh);
  }
  // admin-api did not answer: the newer of what this isolate and the edge cache kept
  const edge = cache && adminOrigin ? await edgeLastGood(cache, edgeKey(adminOrigin, file), file) : null;
  const last = edge && (!hit || edge.at > hit.at) ? edge : hit;
  const usable = last && now - last.at < LAST_GOOD_MS ? last : null;
  logger.warn('[ShortLinks] association file not read from admin-api', { file, failure, served: usable ? usable.status : 503 });
  if (usable) return toResponse(request.method, usable);

  return new Response(request.method === 'HEAD' ? null : JSON.stringify({ error: 'unavailable' }), {
    status: 503,
    headers: { ...HEADERS, 'Cache-Control': 'no-store', 'Retry-After': '60' },
  });
}
