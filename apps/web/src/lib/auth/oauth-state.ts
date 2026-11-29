/** Per-attempt browser state and PKCE for the web OAuth callbacks. */
import { RETURN_COOKIE, SILENT_COOKIE } from './silent-sign-in';

const STATE_COOKIE = 'auth_state';
const STATE_COOKIE_PATH = '/api/callback';
const STATE_MAX_AGE = 600; // 10 minutes

export function stateCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: 'lax' as const, path: STATE_COOKIE_PATH, maxAge: STATE_MAX_AGE };
}

/** A fresh unguessable nonce (hex, 256 bits). */
export function newStateNonce(): string {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
}

/** The authorize URL with its state replaced by `nonce`. */
export function withState(authorizeUrl: string, nonce: string): string {
  const url = new URL(authorizeUrl);
  url.searchParams.set('state', nonce);
  return url.toString();
}

/**
 * PKCE (RFC 7636): every authorize also sends an S256 code_challenge; its
 * verifier is kept next to the state cookie (same path and lifetime), bound
 * to the state nonce, and sent with the code exchange. A leaked code can't
 * be redeemed without it, and the auth server can then require PKCE.
 */
const PKCE_COOKIE = 'auth_pkce';

/** The verifier stored for this callback's `state`, if any. */
export function pkceVerifierFor(state: string | null | undefined, cookie: string | null | undefined): string | undefined {
  if (!state || !cookie) return undefined;
  const dot = cookie.indexOf('.');
  if (dot <= 0 || !stateMatches(state, cookie.slice(0, dot))) return undefined;
  return cookie.slice(dot + 1) || undefined;
}

/** The callback belongs to this browser's sign-in: `state` equals the cookie. */
export function stateMatches(state: string | null | undefined, cookie: string | null | undefined): boolean {
  if (!isOAuthState(state) || !cookie || state.length !== cookie.length) return false;
  let diff = 0;
  for (let i = 0; i < state.length; i++) diff |= state.charCodeAt(i) ^ cookie.charCodeAt(i);
  return diff === 0;
}

function isOAuthState(state: string | null | undefined): state is string {
  return typeof state === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(state);
}

type Callback = 'sign-in' | 'add-account';

interface Attempt {
  callback: Callback;
  locale: string;
  verifier?: string;
  returnPath?: string | null;
  silent?: boolean;
}

type CookieScope = { name: string; path: string };
type CookieReader = { get(name: string): { value: string } | undefined };

function attemptName(state: string): string {
  return `auth_attempt_${state}`;
}

/** Each tab keeps its own verifier and navigation until its callback or the ten-minute expiry. */
export function oauthAttemptCookie(state: string, attempt: Attempt, secure: boolean) {
  const name = attemptName(state);
  const value = JSON.stringify(attempt);
  // Leave room for the cookie attributes within the browser's 4 KiB limit.
  const boundedValue = encodeURIComponent(value).length <= 3800
    ? value
    : JSON.stringify({ ...attempt, returnPath: null });
  return { name, value: boundedValue, options: stateCookieOptions(secure) };
}

export function readOAuthAttempt(cookies: CookieReader, state: string | null, callback: Callback):
  (Attempt & { clear: CookieScope[] }) | null {
  if (!isOAuthState(state)) return null;
  const name = attemptName(state);
  const cookie = cookies.get(name);
  if (cookie) {
    try {
      const attempt: Attempt = JSON.parse(cookie.value);
      if (attempt.callback !== callback || typeof attempt.locale !== 'string') return null;
      return { ...attempt, clear: [{ name, path: STATE_COOKIE_PATH }] };
    } catch {
      return null;
    }
  }

  // An authorize started on the previous release may still be in flight.
  // Its shared cookies are spent only when the returned state matches them.
  if (!stateMatches(state, cookies.get(STATE_COOKIE)?.value)) return null;
  return {
    callback,
    locale: cookies.get('auth_locale')?.value ?? '',
    verifier: pkceVerifierFor(state, cookies.get(PKCE_COOKIE)?.value),
    returnPath: cookies.get(RETURN_COOKIE)?.value ?? null,
    silent: cookies.get(SILENT_COOKIE)?.value === '1',
    clear: [
      { name: STATE_COOKIE, path: STATE_COOKIE_PATH },
      { name: PKCE_COOKIE, path: STATE_COOKIE_PATH },
      { name: RETURN_COOKIE, path: '/' },
      { name: SILENT_COOKIE, path: '/' },
    ],
  };
}
