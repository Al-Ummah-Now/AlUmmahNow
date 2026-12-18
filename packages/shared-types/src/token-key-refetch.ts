/**
 * Signing-key rotation (AlUmmahNowAuth#13): Auth publishes a new signing key
 * an hour before it signs, signs with it, and retires the old key a day later.
 *
 * For clients with an instance-local JWKS cache, withKeyRefetch rebuilds the
 * client after a live token fails verification, at most once per
 * KEY_REFETCH_GAP_MS. OpenAuth 1.2.3 shares its cache by issuer and refreshes
 * keys internally.
 */

/** Minimum gap between two rebuilds, so bad tokens cannot force a JWKS fetch per request. */
export const KEY_REFETCH_GAP_MS = 30_000;

/** The token's `exp` is in the past, or the token is not a readable JWT. */
export function tokenExpired(token: string, now: number = Date.now()): boolean {
  try {
    const part = token.split('.')[1];
    if (!part) return true;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp !== 'number' || exp * 1000 <= now;
  } catch {
    return true;
  }
}

type AnyClient = { verify: (subjects: any, token: string, ...rest: any[]) => Promise<any> };

/**
 * A client that delegates to `make()`'s client, rebuilding it once when a
 * live token fails to verify. `verify` results are returned unchanged.
 */
export function withKeyRefetch<C extends AnyClient>(make: () => C, now: () => number = Date.now): C {
  let current = make();
  let rebuiltAt = -Infinity;
  const wrapper = {} as Record<string, unknown>;
  for (const key of Object.keys(current)) {
    const value = (current as Record<string, unknown>)[key];
    wrapper[key] = typeof value === 'function' ? (...args: unknown[]) => ((current as Record<string, unknown>)[key] as (...a: unknown[]) => unknown)(...args) : value;
  }
  wrapper.verify = async (subjects: unknown, token: string, ...rest: unknown[]) => {
    const first = await current.verify(subjects, token, ...rest);
    if (!first?.err || tokenExpired(token, now())) return first;
    const t = now();
    // t < rebuiltAt: the clock moved back; allow a rebuild
    if (t - rebuiltAt < KEY_REFETCH_GAP_MS && t >= rebuiltAt) return first;
    rebuiltAt = t;
    current = make();
    return current.verify(subjects, token, ...rest);
  };
  return wrapper as C;
}

/**
 * Workers refuse to settle a promise in a request other than the one that created it
 * (handle_cross_request_promise_resolution), and to share I/O between requests. OpenAuth keeps
 * its discovery and JWKS fetch in a module-level cache, in-flight promise included: when the
 * request that started the fetch ends first, every other request awaiting it throws this, and
 * the token was answered 401 as if it were invalid (prod 2026-12-01, GET /api/channels/access).
 */
const CROSS_REQUEST = /request that has since ended|can never settle|on behalf of a different request/i;

export function isCrossRequestError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return CROSS_REQUEST.test(message);
}

/**
 * A client whose `verify` drops OpenAuth's shared key cache and verifies once more when the
 * key fetch it waited on belonged to another, finished request. Other errors are thrown as they
 * were; `verify` results are returned unchanged.
 */
export function withCrossRequestRetry<C extends AnyClient>(client: C, clearCache: () => void): C {
  const verify = client.verify.bind(client);
  return {
    ...client,
    verify: async (subjects: unknown, token: string, ...rest: unknown[]) => {
      try {
        return await verify(subjects, token, ...rest);
      } catch (error) {
        if (!isCrossRequestError(error)) throw error;
        clearCache();
        return verify(subjects, token, ...rest);
      }
    },
  };
}
