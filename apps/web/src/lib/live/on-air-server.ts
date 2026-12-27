import { buildApiUrl } from '@/lib/api/api-client';
import { logger } from '@/lib/logger-server';
import { onAirPath, parseOnAir, type OnAirStream } from './on-air';

/** Who is live, read for the page's HTML as a visitor: never with the viewer's session, so nobody's private stream is in it. */
export async function getOnAir(): Promise<OnAirStream[] | null> {
  try {
    const response = await fetch(buildApiUrl(onAirPath({})), { headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!response.ok) {
      logger.warn('[getOnAir] API error', { status: response.status });
      return null;
    }
    return parseOnAir(await response.json());
  } catch (error) {
    logger.error('[getOnAir] Request failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
