/** Per-attempt browser state and PKCE for the web OAuth callbacks. */
import { RETURN_COOKIE, SILENT_COOKIE } from './silent-sign-in';

const STATE_COOKIE = 'auth_state';
const STATE_COOKIE_PATH = '/api/callback';
const STATE_MAX_AGE = 600; // 10 minutes
/**
 * An interactive sign-in can take a while (a sign-up waiting for its e-mail code, a new passkey,
 * a password reset), and the auth server keeps its side for 24 hours. Ten minutes refused
 * people who took longer (#2200). A silent attempt answers in seconds.
 */
export const ATTEMPT_MAX_AGE = 60 * 60; // 1 hour
export const SILENT_ATTEMPT_MAX_AGE = STATE_MAX_AGE;

export function stateCookieOptions(secure: boolean, maxAge: number = STATE_MAX_AGE) {
  return { httpOnly: true, secure, sameSite: 'lax' as const, path: STATE_COOKIE_PATH, maxAge };
}

/**
 * A fresh unguessable nonce (hex, 256 bits). A restarted sign-in's nonce starts with `r` (never
 * hex) instead, so its callback knows a restart already happened and never restarts again.
 */
export function newStateNonce(restart = false): string {
  const hex = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  return restart ? `r${hex.slice(1)}` : hex;
}

/** The state of a sign-in the callback already restarted once. */
export function isRestartState(state: string | null | undefined): boolean {
  return isOAuthState(state) && state.startsWith('r');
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
  /** When the attempt started (epoch seconds), for the logs. */
  at?: number;
}

type CookieScope = { name: string; path: string };
type CookieReader = { get(name: string): { value: string } | undefined };

const ATTEMPT_PREFIX = 'auth_attempt_';

function attemptName(state: string): string {
  return `${ATTEMPT_PREFIX}${state}`;
}

/** Each tab keeps its own verifier and navigation until its callback or the cookie's expiry. */
export function oauthAttemptCookie(state: string, attempt: Attempt, secure: boolean, now: number = Date.now()) {
  const name = attemptName(state);
  const stamped: Attempt = { ...attempt, at: attempt.at ?? Math.floor(now / 1000) };
  const value = JSON.stringify(stamped);
  // Leave room for the cookie attributes within the browser's 4 KiB limit.
  const boundedValue = encodeURIComponent(value).length <= 3800
    ? value
    : JSON.stringify({ ...stamped, returnPath: null });
  return { name, value: boundedValue, options: stateCookieOptions(secure, attempt.silent ? SILENT_ATTEMPT_MAX_AGE : ATTEMPT_MAX_AGE) };
}

/**
 * Why a callback found no attempt of this browser for its state (#2200). No personal data.
 * - `no_state` / `malformed_state`: the callback URL carries no usable state.
 * - `attempt_unreadable`: this state's cookie exists but belongs to the other callback or is damaged.
 * - `restart_cookie_lost`: the sign-in was already restarted once and its fresh cookie is gone
 *   too: this browser does not keep the cookie (blocked cookies, a private mode).
 * - `other_attempts_only`: this browser has other attempts but not this one: an older callback
 *   (the back button, a reused or bookmarked callback URL), or this one expired.
 * - `no_attempt`: no attempt at all: it expired, the sign-in started in another browser or
 *   app, cookies were cleared, or a link preview or bot followed the URL.
 */
export type AttemptRefusal =
  | 'no_state'
  | 'malformed_state'
  | 'attempt_unreadable'
  | 'restart_cookie_lost'
  | 'other_attempts_only'
  | 'no_attempt';

export function diagnoseMissingAttempt(
  cookies: CookieReader & { getAll?: () => Array<{ name: string }> },
  state: string | null,
): { reason: AttemptRefusal; attemptCookies: number; legacyStateCookie: boolean } {
  const names = cookies.getAll?.().map((c) => c.name) ?? [];
  const attemptCookies = names.filter((n) => n.startsWith(ATTEMPT_PREFIX)).length;
  const legacyStateCookie = !!cookies.get(STATE_COOKIE);
  const reason: AttemptRefusal = !state
    ? 'no_state'
    : !isOAuthState(state)
      ? 'malformed_state'
      : cookies.get(attemptName(state))
        ? 'attempt_unreadable'
        : isRestartState(state)
          ? 'restart_cookie_lost'
          : attemptCookies > 0 || legacyStateCookie
            ? 'other_attempts_only'
            : 'no_attempt';
  return { reason, attemptCookies, legacyStateCookie };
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
