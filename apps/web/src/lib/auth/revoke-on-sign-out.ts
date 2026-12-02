/**
 * Revokes an account's refresh token at the issuer when it signs out of this
 * app (single sign-out's front channel, "Sign out", removing an account).
 *
 * The session cookie holds the tokens, so clearing it only signs this browser
 * out: a copy of the cookie (or of the refresh token) would keep working for
 * the refresh token's 30 days. The auth server's POST /token/revoke (RFC 7009,
 * public clients identify themselves with client_id; holding the token is the
 * proof) deletes the refresh token, so a copy stops working when its 15-minute
 * access token expires.
 *
 * Best effort: a failure or a slow issuer never blocks signing out. Every
 * sign-out path that drops tokens goes through this.
 */
import { logger } from '@/lib/logger-server';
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
  deps: { issuer?: string; adminApiUrl?: string; preview?: boolean; fetch?: Fetch } = {},
): Promise<boolean> {
  const doFetch = deps.fetch ?? fetch;
  const issuer = deps.issuer ?? process.env.Issuer;
  const preview = deps.preview ?? process.env.NEXTJS_ENV === 'preview';
  const adminApiUrl = deps.adminApiUrl ?? (preview ? process.env.ADMIN_API_URL : undefined);
  const checks = [issuer, adminApiUrl].filter((u): u is string => Boolean(u));
  for (const url of new Set(checks)) {
    if (await checkMaintenanceEndpoint(url, doFetch)) return true;
  }
  return false;
}

async function defaultVerifyAccessToken(token: string): Promise<boolean> {
  try {
    const [{ getOpenAuthClient }, { subjects }] = await Promise.all([
      import('./openauth-client'),
      import('../auth'),
    ]);
    const verified = await getOpenAuthClient().verify(subjects, token);
    return !verified.err && Boolean(verified.subject);
  } catch {
    return false;
  }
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

  const preview = process.env.NEXTJS_ENV === 'preview';
  if (
    !maintenance
    && verifiedAccessTokens.length > 0
    && (refreshTokens.length === 0 || preview)
    && (await isSignOutMaintenanceActive({
      issuer: refreshTokens.length === 0 ? issuer : undefined,
      adminApiUrl: preview ? process.env.ADMIN_API_URL : undefined,
      preview,
      fetch: doFetch,
    }))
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
  // session cookies stop working immediately across web, admin-web and APIs (#762).
  if (verifiedAccessTokens.length > 0) {
    const kv = deps.kv === undefined ? await getRevocationKv() : (deps.kv ?? undefined);
    if (!kv?.put) return;
    await Promise.all(verifiedAccessTokens.map((token) => revokeVerifiedAccessToken(kv, token, 'single_sign_out', deps.now)));
  }
}
