/**
 * Server loader for public downloadable releases from api-videos GET /api/v1/app-config/downloads.
 */
import { PublicDownloadsResponseSchema, type PublicDownloadsResponse } from '@al-ummah/shared-types';
import { buildApiUrl } from '@/lib/api/api-client';
import { logger } from '@/lib/logger';

export async function fetchPublicDownloads(fetchImpl: typeof fetch = fetch): Promise<PublicDownloadsResponse | null> {
  try {
    const res = await fetchImpl(buildApiUrl('/api/v1/app-config/downloads'), { cache: 'no-store' });
    if (res.status === 404) return null;
    if (!res.ok) {
      logger.warn('[Apps] Public downloads API returned error', { status: res.status });
      return null;
    }
    const json = await res.json();
    const parsed = PublicDownloadsResponseSchema.safeParse(json);
    if (!parsed.success || parsed.data.files.length === 0) {
      if (!parsed.success) logger.warn('[Apps] Public downloads response failed validation', { error: parsed.error.message });
      return null;
    }
    return parsed.data;
  } catch (err) {
    logger.warn('[Apps] Failed to load public downloads', { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
