'use client';

/**
 * Client-side access to the active account's access token.
 *
 * Auth cookies are httpOnly, so the token is obtained from the same-origin
 * /api/auth/token endpoint and cached in memory for a short time.
 * Use fetchClientAuthToken() (async). getClientAuthToken() returns the cached
 * value synchronously (null until the first fetch completes).
 */

interface TokenInfo {
  accessToken: string | null;
  channelId: string | null;
  userId?: string;
  /** When accessToken expires (epoch ms), when the server knows */
  expiresAt?: number | null;
  /** The token could not be asked for (no internet, a server error): it says nothing about being signed in */
  unavailable?: boolean;
  /** No token because the sign-in of the account here ended, not because nobody is signed in */
  signInEnded?: boolean;
}

const TTL_MS = 60_000;
/** Stop using a cached token this long before it expires (the server refreshes it). */
const EXPIRY_MARGIN_MS = 90_000;
/** Everyone waits for the same read: on a connection that died without a word it must end. */
const ANSWER_WITHIN_MS = 30_000;

function isFresh(entry: { info: TokenInfo; at: number }, now: number): boolean {
  if (now - entry.at >= TTL_MS) return false;
  const expiresAt = entry.info.expiresAt;
  return typeof expiresAt !== 'number' || expiresAt - now > EXPIRY_MARGIN_MS;
}
let cached: { info: TokenInfo; at: number } | null = null;
let inflight: Promise<TokenInfo> | null = null;
/** Bumped by clearClientAuthToken: a read started before the clear never fills the cache. */
let epoch = 0;

async function readToken(mine: number): Promise<TokenInfo> {
  try {
    const res = await fetch('/api/auth/token', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(ANSWER_WITHIN_MS) });
    const info: TokenInfo = res.ok ? await res.json() : { accessToken: null, channelId: null, ...(res.status >= 500 || res.status === 429 ? { unavailable: true } : {}) };
    if (mine === epoch) cached = { info, at: Date.now() };
    return info;
  } catch {
    return { accessToken: null, channelId: null, unavailable: true };
  }
}

export async function fetchClientAuthInfo(force = false): Promise<TokenInfo> {
  if (typeof window === 'undefined') return { accessToken: null, channelId: null };
  if (!force && cached && isFresh(cached, Date.now())) return cached.info;
  if (inflight) return inflight;
  const mine = epoch;
  const request: Promise<TokenInfo> = readToken(mine).finally(() => {
    if (inflight === request) inflight = null;
  });
  inflight = request;
  return request;
}

export async function fetchClientAuthToken(force = false): Promise<string | null> {
  return (await fetchClientAuthInfo(force)).accessToken;
}

/**
 * "Bearer <token>" for an upload that must outlive a lost connection: null only when the person is
 * signed out, and an error when it cannot be told (no internet), so the upload waits instead of asking
 * them to sign in.
 */
export async function fetchUploadAuthorization(force = false): Promise<string | null> {
  let info = await fetchClientAuthInfo(force);
  // A failed read may be the cached one: ask again before saying it cannot be told
  if (!info.accessToken && info.unavailable && !force) info = await fetchClientAuthInfo(true);
  if (info.accessToken) return `Bearer ${info.accessToken}`;
  if (info.unavailable) throw new Error('The access token could not be fetched');
  return null;
}

/**
 * The realtime ticket could not be minted for now (Auth or the realtime server
 * did not answer). Thrown, not returned as null, so the socket asks again
 * later instead of staying signed out until it reconnects.
 */
export class RealtimeTicketUnavailableError extends Error {
  constructor(readonly retryAfterMs: number | null) {
    super('Realtime ticket unavailable for now');
    this.name = 'RealtimeTicketUnavailableError';
  }
}

function retryAfterMs(res: Response): number | null {
  const seconds = Number(res.headers?.get?.('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/**
 * Fetch a fresh single-use ticket for each socket authentication, including
 * concurrent connections. null: signed out (or refused); throws
 * RealtimeTicketUnavailableError when it may work a little later.
 */
export async function fetchRealtimeToken(): Promise<string | null> {
  if (typeof window === 'undefined') return null;
  let res: Response;
  try {
    res = await fetch('/api/realtime/token', { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new RealtimeTicketUnavailableError(null);
  }
  if (res.status >= 500) throw new RealtimeTicketUnavailableError(retryAfterMs(res));
  if (!res.ok) return null;
  try {
    const { ticket } = (await res.json()) as { ticket?: unknown };
    return typeof ticket === 'string' && ticket.startsWith('wst_') ? ticket : null;
  } catch {
    return null;
  }
}

/** Synchronous accessor for the last fetched token (may be null). */
export function getClientAuthToken(): string | null {
  if (typeof window !== 'undefined' && !cached) void fetchClientAuthInfo();
  return cached?.info.accessToken ?? null;
}

/**
 * Forget the cached token, and any read still running. Call it when the active
 * account changes: the cached token is the previous account's for up to a minute.
 */
export function clearClientAuthToken(): void {
  cached = null;
  inflight = null;
  epoch += 1;
}

/** Authorization (+channelId) headers for direct API calls from the browser. */
export async function getClientAuthHeaders(): Promise<Record<string, string>> {
  const info = await fetchClientAuthInfo();
  const h: Record<string, string> = {};
  if (info.accessToken) h['Authorization'] = `Bearer ${info.accessToken}`;
  if (info.channelId) h['channelId'] = info.channelId;
  return h;
}

/** Sync variant kept for existing callers; uses the cached token. */
export function getAuthHeaders(): Record<string, string> {
  const token = getClientAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
