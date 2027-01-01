/** `GET /api/ads` (docs/features/ads.md): the same answer for everyone, so nothing about the person is sent. */
import { readAds, type AdItem, type AdLanguage, type AdSurface } from '@al-ummah/shared-types';
import { getApiUrl } from '@/lib/runtime-config';
import { logger } from '@/lib/logger-client';

/** Slower than this: no ad */
export const ADS_TIMEOUT_MS = 5000;

export async function fetchAds(surface: AdSurface, lang: AdLanguage, signal: AbortSignal): Promise<AdItem[]> {
  try {
    const res = await fetch(`${getApiUrl()}/api/ads?surface=${surface}&platform=web&lang=${lang}`, { credentials: 'omit', signal });
    if (res.ok) return readAds(await res.json());
    logger.warn('[ads] Unexpected answer', { status: res.status });
  } catch (error) {
    if (!signal.aborted) logger.debug('[ads] No answer', { error });
  }
  return [];
}
