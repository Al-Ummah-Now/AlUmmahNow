/** Requests to one TUS upload at Bunny, shared by the proxy (endpoints/video/tus) and the queued send (uploads/bunny-send.ts). */
import { logger } from '../logger';

export const BUNNY_TUS_ENDPOINT = 'https://video.bunnycdn.com/tusupload';
/** The check after a create is a safety net: it may not hold the upload up for long. */
const BUNNY_CREATE_CHECK_TIMEOUT_MS = 5_000;

/** Bunny says it does not have the upload. */
export const isGoneStatus = (status: number): boolean => status === 404 || status === 410;

export function bunnyUploadLocation(location: string | null): string | undefined {
  if (!location) return undefined;
  const url = URL.parse(location, BUNNY_TUS_ENDPOINT);
  if (url?.origin === new URL(BUNNY_TUS_ENDPOINT).origin && !url.username && !url.password &&
      url.pathname.startsWith('/tusupload/') && !url.hash) return url.href;
  return undefined;
}

// The Workers runtime supports manual redirects. Reject the response before any TUS state changes.
export async function fetchBunnyUpload(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Unexpected upload service redirect');
  }
  return response;
}

/**
 * Whether Bunny says it has no upload at the URL it just gave. Only its 404/410 counts: a check that
 * fails or times out proves nothing, and the upload goes ahead.
 */
export async function bunnyLostUpload(url: string, videoId: string, headers: () => Promise<Record<string, string>>): Promise<boolean> {
  try {
    const response = await fetchBunnyUpload(url, {
      method: 'HEAD',
      headers: { ...(await headers()), 'Tus-Resumable': '1.0.0' },
      signal: AbortSignal.timeout(BUNNY_CREATE_CHECK_TIMEOUT_MS),
    });
    return isGoneStatus(response.status);
  } catch (error) {
    logger.debug('[TUS Proxy] Could not check the created upload', { videoId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}
