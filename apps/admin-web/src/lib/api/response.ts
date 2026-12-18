import { logger } from '../logger';
import { AdminApiError } from './errors';

const CONNECTION_LOST = /network connection lost|network error|error in input stream|fetch failed|terminated|socket hang up|connection reset/i;

/** Fetch resolves when headers arrive. A connection can still fail while reading the body. */
export async function fetchAdminResponse(
  fetchResponse: (retry: boolean) => Promise<Response>,
  endpoint: string,
  method: string,
  requestId: string,
  signal?: AbortSignal | null,
): Promise<{ response: Response; text: string }> {
  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetchResponse(attempt > 1);
      return { response, text: await response.text() };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined;
      const retry = attempt === 1 && method.toUpperCase() === 'GET' && !signal?.aborted && CONNECTION_LOST.test(`${reason} ${cause ?? ''}`);
      const details = {
        requestId,
        endpoint: endpoint.split('?')[0],
        method,
        ...(response ? { status: response.status, ray: response.headers.get('cf-ray') } : {}),
        attempt,
        error: reason,
        ...(cause ? { cause } : {}),
      };
      const message = response ? '[API Error] Could not read response body' : '[API Error] Network/fetch error';
      if (retry) {
        logger.warn(message, details);
        continue;
      }
      logger.error(message, details);
      throw response ? new AdminApiError('Admin API response interrupted', 502) : new AdminApiError('Admin API unreachable', 503);
    }
  }
}
