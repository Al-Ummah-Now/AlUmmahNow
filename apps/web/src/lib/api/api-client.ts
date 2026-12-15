/**
 * Generic API Client Utility
 *
 * Provides a centralized method for making authenticated API calls
 * with automatic logging, error handling, and header management.
 */

import { getApiUrl } from "@/lib/runtime-config";
import {
  logApiStart,
  logApiEnd,
  logApiStep,
  logApiRequest,
  logApiResponse,
  logApiError,
  logApiSuccess,
  logApiAuth
} from "./logger";
import { reportError } from "@/lib/errors/reporter";
import { isTransientStorageError } from "@al-ummah/shared-types";
import { apiSegment, sanitizeHeaderValue } from "@/lib/security/safe-input";
export { apiSegment };

/**
 * A failed API call made from the browser → admin Errors page (kind "fetch"),
 * with the endpoint name, status and the API's own reference. 401 (the token
 * refresh handles it) and 404 (a normal answer) are not errors.
 */
function reportApiFailure(functionName: string, method: string, error: unknown, status: number | null, serverRef?: string | null): void {
  if (typeof window === 'undefined' || status === 401 || status === 404) return;
  const err = error instanceof Error ? error : Object.assign(new Error(`${method} ${functionName} failed${status ? ` (HTTP ${status})` : ''}`), { name: 'ApiError' });
  reportError(err, {
    kind: 'fetch',
    ...(status ? { status } : {}),
    extra: { endpoint: functionName, method, ...(serverRef ? { serverRef } : {}) },
  });
}

export interface ApiRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  functionName: string;
  /** Error statuses that are a normal answer here: not logged or reported as errors */
  expectedStatuses?: readonly number[];
  /** Abort the request (and resolve null) after this many milliseconds */
  timeoutMs?: number;
  /** Caller-owned budget. Its cancellation is expected and omitted from error reporting. */
  signal?: AbortSignal;
  /** Receives the status and body of an error response, for callers that explain it */
  onFailure?: (status: number, body: string) => void;
  /**
   * Retry a request that got no answer because of a transient network error ("Network connection
   * lost."). A GET always is; set it for a write the API treats as idempotent.
   */
  retryNetworkErrors?: boolean;
}

/** Waits before the 2nd and 3rd try of a request that lost its connection (#2201). */
export const NETWORK_RETRY_DELAYS_MS = [250, 750] as const;

/**
 * A fetch that failed before any answer with a transient network error (the Workers runtime's
 * "Network connection lost.", a reset connection). A timeout or an abort is not retried: the caller
 * set that limit. A browser's "Failed to fetch" is a TypeError and is not retried here either.
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  return isTransientStorageError(error);
}

async function fetchRetryingNetworkErrors(url: string, init: RequestInit, timeoutMs: number | undefined, retry: boolean, functionName: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      // A fresh timeout per try: a retry must not inherit the first try's clock
      return await fetch(url, { ...init, ...(timeoutMs && !init.signal ? { signal: AbortSignal.timeout(timeoutMs) } : {}) });
    } catch (error) {
      if (init.signal?.aborted || !retry || attempt >= NETWORK_RETRY_DELAYS_MS.length || !isTransientNetworkError(error)) throw error;
      logApiStep({ functionName, step: `network error, retrying (${attempt + 1}/${NETWORK_RETRY_DELAYS_MS.length})` });
      await new Promise((resolve) => setTimeout(resolve, NETWORK_RETRY_DELAYS_MS[attempt]));
    }
  }
}

export interface AuthContext {
  userId?: string; // Available server-side from JWT decode or session
  channelId?: string;
  accessToken?: string;
  // Note: userId is not sent from client, but available server-side from JWT token or session
}

/**
 * Response body (null on failure) plus the HTTP status (null when no response
 * arrived) and, for an error response, its JSON body when it had one.
 */
export interface ApiResult<T> {
  data: T | null;
  status: number | null;
  errorBody?: unknown;
  cancelled?: true;
}

/**
 * Make an authenticated API request with comprehensive logging
 */
export async function apiRequest<T>(
  options: ApiRequestOptions,
  authContext?: AuthContext
): Promise<T | null> {
  return (await sendApiRequest<T>(options, authContext)).data;
}

async function sendApiRequest<T>(
  options: ApiRequestOptions,
  authContext?: AuthContext
): Promise<ApiResult<T>> {
  const { method, url, body, headers = {}, functionName, timeoutMs, signal } = options;

  logApiStart({ functionName, method, url });

  try {
    // Build headers
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...headers,
    };

    // Add authentication headers if context provided
    if (authContext) {
      const safeToken = sanitizeHeaderValue(authContext.accessToken, 4096);
      if (safeToken) {
        requestHeaders['Authorization'] = `Bearer ${safeToken}`;
      }
      const safeChannelId = sanitizeHeaderValue(authContext.channelId, 128);
      if (safeChannelId) {
        requestHeaders['channelId'] = safeChannelId;
      }

      // Log auth only if we have actual auth data
      if (authContext.accessToken) {
        logApiAuth(functionName, {
          hasToken: !!authContext.accessToken,
          tokenLength: authContext.accessToken?.length
        });
      }
    }

    // Log request
    logApiRequest({
      functionName,
      method,
      url,
      headers: requestHeaders,
      body
    });

    // Make request
    const fetchOptions: RequestInit = {
      method,
      headers: requestHeaders,
      ...(signal ? { signal } : {}),
    };

    if (body) {
      fetchOptions.body = JSON.stringify(body);
    }

    const retry = options.retryNetworkErrors ?? (method === 'GET');
    const response = await fetchRetryingNetworkErrors(url, fetchOptions, timeoutMs, retry, functionName);

    // Log response
    logApiResponse({
      functionName,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      headers: response.headers
    });

    // Handle errors
    if (!response.ok) {
      const errorText = await response.text();
      const expected = options.expectedStatuses?.includes(response.status) ?? false;
      if (expected) logApiStep({ functionName, step: `answered ${response.status}` });
      else logApiError(functionName, 'API request failed', {
        status: response.status,
        statusText: response.statusText,
        errorBody: errorText
      });
      options.onFailure?.(response.status, errorText);
      logApiEnd(functionName, false);
      let errorBody: unknown;
      try {
        errorBody = errorText ? JSON.parse(errorText) : undefined;
      } catch {
        errorBody = undefined;
      }
      if (!expected) reportApiFailure(functionName, method, null, response.status, response.headers.get('X-Error-Ref'));
      return { data: null, status: response.status, errorBody };
    }

    // 204 No Content (e.g. DELETE /api/upload-defaults/:id) has no body to parse;
    // treating it as an error made successful deletes look like failures
    if (response.status === 204) {
      logApiEnd(functionName, true);
      return { data: { success: true } as T, status: response.status };
    }

    // Parse response
    logApiStep({ functionName, step: 'Parsing response body' });
    const result = await response.json();
    logApiSuccess(functionName, 'Request completed successfully', result);
    logApiEnd(functionName, true);

    return { data: result as T, status: response.status };
  } catch (error) {
    if (signal?.aborted && (error === signal.reason ||
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')))) {
      logApiStep({ functionName, step: 'request budget expired' });
      logApiEnd(functionName, false);
      return { data: null, status: null, cancelled: true };
    }
    logApiError(functionName, 'Exception caught', error);
    logApiEnd(functionName, false);
    reportApiFailure(functionName, method, error, null);
    return { data: null, status: null };
  }
}

/**
 * Called once when an API answers 401: refreshes the tokens and returns the
 * auth context to retry with, or null to give up.
 */
export type UnauthorizedHandler = (authContext: AuthContext) => Promise<AuthContext | null>;

/** Default UnauthorizedHandler: refresh through the session cookie. */
export const refreshAuthAfterUnauthorized: UnauthorizedHandler = async (authContext) => {
  if (!authContext.accessToken) return null;
  // Imported lazily: the session manager imports this module too
  const { SessionManager } = await import('../auth/session-manager');
  const accessToken = await SessionManager.refreshAfterUnauthorized(authContext.userId, authContext.accessToken);
  return accessToken ? { ...authContext, accessToken } : null;
};

/**
 * A signed-out read from the server carries this device's blocks (X-Viewer-Blocks, from the `aun_vb` cookie),
 * so api-videos leaves blocked channels out of the list before the page renders (wiki AUN-VIEWER-BLOCKS).
 * Signed in, the token already does it.
 */
async function withGuestBlocks(options: ApiRequestOptions, authContext: AuthContext | null): Promise<ApiRequestOptions> {
  if (options.method !== 'GET' || authContext?.accessToken) return options;
  try {
    // Imported lazily: it reads next/headers, which only the server has
    const { guestBlockHeaders } = await import('../viewer-blocks/server');
    const extra = await guestBlockHeaders();
    return Object.keys(extra).length ? { ...options, headers: { ...options.headers, ...extra } } : options;
  } catch {
    return options;
  }
}

/**
 * Make an authenticated API request using server-side cookies
 * This requires 'use server' and must be called from server actions
 *
 * A 401 for a request that carried a token is retried exactly once, after
 * `onUnauthorized` has refreshed the token (never more: no loops).
 */
export async function apiRequestServer<T>(
  options: ApiRequestOptions,
  getAuth: () => Promise<AuthContext | null>,
  requireAuth: boolean = false,
  onUnauthorized: UnauthorizedHandler = refreshAuthAfterUnauthorized
): Promise<T | null> {
  return (await apiRequestServerResult<T>(options, getAuth, requireAuth, onUnauthorized)).data;
}

/**
 * apiRequestServer that also returns the status and the error body, for
 * callers that show a specific message per API error code.
 */
export async function apiRequestServerResult<T>(
  options: ApiRequestOptions,
  getAuth: () => Promise<AuthContext | null>,
  requireAuth: boolean = false,
  onUnauthorized: UnauthorizedHandler = refreshAuthAfterUnauthorized
): Promise<ApiResult<T>> {
  const { functionName } = options;

  logApiStep({ functionName, step: 'Getting authentication context' });
  const authContext = await getAuth();

  if (!authContext && requireAuth) {
    logApiError(functionName, 'Authentication required but not available');
    return { data: null, status: 401 };
  }

  const first = await sendApiRequest<T>(await withGuestBlocks(options, authContext), authContext || undefined);
  if (first.status !== 401 || !authContext?.accessToken) {
    return first;
  }

  let renewed: AuthContext | null = null;
  try {
    renewed = await onUnauthorized(authContext);
  } catch (error) {
    logApiError(functionName, 'Token refresh after 401 failed', error);
  }
  if (!renewed?.accessToken || renewed.accessToken === authContext.accessToken) {
    logApiStep({ functionName, step: '401: no renewed token, not retrying' });
    return first;
  }

  logApiStep({ functionName, step: '401: retrying once with a refreshed token' });
  return sendApiRequest<T>(options, { ...authContext, ...renewed });
}

/**
 * Helper to build full API URL. Guards against path traversal (`..`),
 * protocol-relative paths (`//`), backslashes, and control characters.
 */
export function buildApiUrl(path: string): string {
  if (path.startsWith('//') || path.includes('\\') || /[\u0000-\u001F\u007F]/.test(path)) {
    throw new Error('Invalid API path');
  }
  const pathname = path.split(/[?#]/, 1)[0];
  if (pathname && pathname.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error('Invalid API path');
  }
  return `${getApiUrl()}${path}`;
}

/**
 * Helper to build query parameters
 */
export function buildQueryParams(params: Record<string, unknown>): string {
  const queryParams = new URLSearchParams();

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      queryParams.append(key, String(value));
    }
  });

  const queryString = queryParams.toString();
  return queryString ? `?${queryString}` : '';
}
