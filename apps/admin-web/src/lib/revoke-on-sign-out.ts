/**
 * Revokes the admin session's refresh token at the issuer when admin-web signs
 * out ("Log out" and single sign-out's front channel).
 *
 * admin_session holds the tokens, so clearing it only signs this browser out:
 * a copy of the cookie (or of the refresh token) would keep working for the
 * refresh token's lifetime. The auth server's POST /token/revoke (RFC 7009,
 * public clients identify themselves with client_id; holding the token is the
 * proof) deletes the refresh token. Verified access tokens are also recorded
 * in TOKEN_REVOCATIONS so a copied session is rejected when the write is visible.
 *
 * Best effort: a failure or a slow issuer never blocks signing out. Every
 * sign-out path that drops tokens goes through this.
 */
import { logger } from '@/lib/logger';
import { LEGACY_ACCESS_COOKIE, LEGACY_REFRESH_COOKIE, SESSION_COOKIE_NAME, parseSessionCookie } from '@/lib/session-cookie';
import { getRevocationKv, revokeVerifiedAccessToken, type RevocationKv } from './token-revocation';

export interface RevocableTokens {
  userId: string;
  refreshToken: string;
  accessToken?: string;
}

/** How long one revocation may take before sign-out goes on without it. */
export const REVOKE_TIMEOUT_MS = 3000;

type Fetch = typeof fetch;
type VerifyAccessToken = (token: string) => Promise<boolean>;

async function checkMaintenanceEndpoint(baseUrl: string | undefined, doFetch: Fetch): Promise<boolean> {
  if (!baseUrl) return false;
  try {
    const endpoint = new URL('/public/maintenance', new URL(baseUrl).origin).toString();
    const res = await doFetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { active?: boolean } | null;
    return data?.active === true;
  } catch {
    return false;
  }
}

export async function isSignOutMaintenanceActive(
  deps: { issuer?: string; fetch?: Fetch } = {},
): Promise<boolean> {
  const doFetch = deps.fetch ?? fetch;
  const issuer = deps.issuer ?? process.env.Issuer;
  return checkMaintenanceEndpoint(issuer, doFetch);
}

async function defaultVerifyAccessToken(token: string): Promise<boolean> {
  try {
    const [{ getAuthClient }, { subjects }] = await Promise.all([
      import('./auth'),
      import('@/interfaces/subjects'),
    ]);
    const client = await getAuthClient();
    const verified = await client.verify(subjects, token);
    return !verified.err && Boolean(verified.subject);
  } catch {
    return false;
  }
}

/** The tokens a sign-out request carries: admin_session and the legacy cookies. */
export function refreshTokensOf(cookies: { get(name: string): { value: string } | undefined }): RevocableTokens[] {
  const out: RevocableTokens[] = [];
  const session = cookies.get(SESSION_COOKIE_NAME)?.value;
  const parsed = session ? parseSessionCookie(session) : null;
  if (parsed?.refreshToken || parsed?.accessToken) {
    out.push({ userId: '', refreshToken: parsed.refreshToken, accessToken: parsed.accessToken });
  }
  const legacyRefresh = cookies.get(LEGACY_REFRESH_COOKIE)?.value;
  const legacyAccess = cookies.get(LEGACY_ACCESS_COOKIE)?.value;
  if (
    (legacyRefresh && legacyRefresh !== parsed?.refreshToken)
    || (legacyAccess && legacyAccess !== parsed?.accessToken)
  ) {
    out.push({
      userId: '',
      refreshToken: legacyRefresh && legacyRefresh !== parsed?.refreshToken ? legacyRefresh : '',
      accessToken: legacyAccess && legacyAccess !== parsed?.accessToken ? legacyAccess : undefined,
    });
  }
  return out;
}

async function deferSignOutRevocation(
  issuer: string,
  payload: { refreshTokens: string[]; accessTokens: string[]; clientId?: string },
  doFetch: Fetch,
): Promise<boolean> {
  let deferUrl: string;
  try {
    deferUrl = new URL('/token/revoke/defer', new URL(issuer).origin).toString();
  } catch {
    logger.error('[auth] Cannot defer token revocation during maintenance: invalid issuer URL');
    return false;
  }
  try {
    const res = await doFetch(deferUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        refresh_tokens: payload.refreshTokens,
        access_tokens: payload.accessTokens,
        ...(payload.clientId ? { client_id: payload.clientId } : {}),
      }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.error('[auth] Deferred token revocation during maintenance failed', { status: res.status });
      return false;
    }
    return true;
  } catch (error) {
    logger.error('[auth] Deferred token revocation during maintenance errored', {
      error: error instanceof Error ? error.name : String(error),
    });
    return false;
  }
}

export async function revokeTokensOnSignOut(
  accounts: RevocableTokens[],
  deps: {
    issuer?: string;
    clientId?: string;
    fetch?: Fetch;
    kv?: RevocationKv | null;
    verifyAccessToken?: VerifyAccessToken;
    now?: number;
  } = {},
): Promise<void> {
  const issuer = deps.issuer ?? process.env.Issuer;
  const clientId = deps.clientId ?? process.env.ClientId;
  const doFetch = deps.fetch ?? fetch;
  const refreshTokens = accounts.map((a) => a?.refreshToken).filter((t): t is string => typeof t === 'string' && t.length > 0);
  const accessTokens = [...new Set(accounts.map((a) => a?.accessToken).filter((t): t is string => typeof t === 'string' && t.length > 0))];

  let maintenance = false;
  const refusedRefreshTokens: string[] = [];

  if (issuer && refreshTokens.length > 0) {
    let endpoint: string | null = null;
    try {
      endpoint = new URL('/token/revoke', new URL(issuer).origin).toString();
    } catch {
      logger.warn('[auth] Cannot revoke tokens on sign-out: the issuer URL is invalid');
    }
    if (endpoint) {
      await Promise.all(
        refreshTokens.map(async (token) => {
          const body = new URLSearchParams({ token, token_type_hint: 'refresh_token' });
          if (clientId) body.set('client_id', clientId);
          try {
            const res = await doFetch(endpoint!, {
              method: 'POST',
              body,
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
            });
            if (res.status === 503 && res.headers.get('x-error-expected') === 'maintenance') {
              maintenance = true;
              refusedRefreshTokens.push(token);
            }
            if (!res.ok) logger.warn('[auth] Refresh token revocation was refused', { status: res.status });
          } catch (error) {
            logger.warn('[auth] Refresh token revocation failed', { error: error instanceof Error ? error.name : String(error) });
          }
        }),
      );
    }
  }

  const verify = deps.verifyAccessToken ?? defaultVerifyAccessToken;
  const verifiedAccessTokens: string[] = [];
  if (accessTokens.length > 0) {
    for (const token of accessTokens) {
      if (await verify(token)) verifiedAccessTokens.push(token);
    }
  }

  if (
    !maintenance
    && verifiedAccessTokens.length > 0
    && refreshTokens.length === 0
    && (await isSignOutMaintenanceActive({ issuer, fetch: doFetch }))
  ) {
    maintenance = true;
  }

  if (maintenance) {
    if (issuer && (refusedRefreshTokens.length > 0 || verifiedAccessTokens.length > 0)) {
      await deferSignOutRevocation(
        issuer,
        { refreshTokens: refusedRefreshTokens, accessTokens: verifiedAccessTokens, clientId },
        doFetch,
      );
    } else if (refusedRefreshTokens.length > 0 || verifiedAccessTokens.length > 0) {
      logger.error('[auth] Cannot defer token revocation during maintenance: missing issuer');
    }
    return;
  }

  // Also mark verified access tokens revoked in TOKEN_REVOCATIONS KV so copied
  // admin_session cookies stop working immediately after sign-out (#762).
  if (verifiedAccessTokens.length > 0) {
    const kv = deps.kv === undefined ? await getRevocationKv() : (deps.kv ?? undefined);
    if (!kv?.put) return;
    await Promise.all(verifiedAccessTokens.map((token) => revokeVerifiedAccessToken(kv, token, 'single_sign_out', deps.now)));
  }
}
