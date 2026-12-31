'use server';

/** The newest Shorts (GET /api/v1/shorts); the shapes are in lib/home/shorts.ts. */
import { buildApiUrl } from './api-client';
import { logger } from '@/lib/logger-server';
import { viewerBlockHeaders } from '@/lib/viewer-blocks/server';
import { stableImages } from '@/lib/ssr/stable-images';
import { HOME_SHORTS_LIMIT, SHORTS_PAGE_LIMIT, parseShorts, type ShortsPage } from '@/lib/home/shorts';

async function readShorts(limit: number, after?: string): Promise<ShortsPage | null> {
  const query = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
  try {
    const response = await fetch(buildApiUrl(`/api/v1/shorts?${query}`), {
      method: 'GET',
      // The API leaves out what this viewer blocked or is not interested in (wiki AUN-VIEWER-BLOCKS)
      headers: { Accept: 'application/json', ...(await viewerBlockHeaders()) },
    });
    if (!response.ok) {
      logger.warn('[readShorts] API error', { status: response.status });
      return null;
    }
    const page = parseShorts(await response.json());
    // Pictures by the site's own address: the API's expire within hours, and a tab may stay open longer
    return page && stableImages(page).value;
  } catch (error) {
    logger.error('[readShorts] Request failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** The row on Home, or null when the API failed. */
export async function getHomeShorts(): Promise<ShortsPage['data'] | null> {
  return (await readShorts(HOME_SHORTS_LIMIT))?.data ?? null;
}

/** One page of all Shorts, or null when the API failed. */
export async function getShortsPage(after?: string): Promise<ShortsPage | null> {
  return readShorts(SHORTS_PAGE_LIMIT, typeof after === 'string' ? after.slice(0, 64) : undefined);
}
