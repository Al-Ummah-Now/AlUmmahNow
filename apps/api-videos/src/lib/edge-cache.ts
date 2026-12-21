/**
 * Short-lived JSON cache on the Cache API (per colo, no KV writes).
 *
 * Keys are built on the request's own origin because qa, stage and production
 * share one Cloudflare zone, and a fixed hostname would mix their entries. A brand's are kept apart too: a
 * request from another Worker comes in on one internal host for all of them.
 * Values are stored before bunnySigningMiddleware runs, so cached bodies hold
 * plain URLs and every response is signed with a fresh token.
 *
 * Fails open: a cache error is a miss, never a failed request.
 */
import { logger } from './logger';
import { tenantCacheKey } from '@al-ummah/shared-types';

type WaitUntil = ((promise: Promise<unknown>) => void) | null;

function edgeCache(): Cache | undefined {
  return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
}

/** Cache key URL for `path`, scoped to the environment serving `requestUrl`. */
export function edgeCacheUrl(requestUrl: string, path: string): string {
  return `${new URL(requestUrl).origin}/__edge-cache/${path}`;
}

export async function readEdgeCache<T>(url: string): Promise<T | null> {
  try {
    const hit = await edgeCache()?.match(tenantCacheKey(url));
    return hit ? await hit.json<T>() : null;
  } catch (error) {
    logger.warn('[EdgeCache] Read failed', { url, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Stores `value` for `ttlSeconds` in this colo and settles when it is stored. Fails open: a failed write is logged, never thrown. */
export async function putEdgeCache(url: string, value: unknown, ttlSeconds: number): Promise<void> {
  const cache = edgeCache();
  if (!cache) return;
  try {
    await cache.put(tenantCacheKey(url), new Response(JSON.stringify(value), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlSeconds}` },
    }));
  } catch (error) {
    logger.warn('[EdgeCache] Write failed', { url, error: error instanceof Error ? error.message : String(error) });
  }
}

export function writeEdgeCache(url: string, value: unknown, ttlSeconds: number, waitUntil: WaitUntil): void {
  if (!edgeCache()) return;
  const write = putEdgeCache(url, value, ttlSeconds);
  waitUntil?.(write);
}

/** Drops a cached entry in this colo (other colos expire on their TTL). Fails open. */
export function deleteEdgeCache(url: string, waitUntil: WaitUntil): void {
  const cache = edgeCache();
  if (!cache) return;
  const removal = cache.delete(tenantCacheKey(url)).catch(error => {
    logger.warn('[EdgeCache] Delete failed', { url, error: error instanceof Error ? error.message : String(error) });
  });
  waitUntil?.(removal);
}
