/**
 * Token refresh for the middleware: every page render, RSC fetch and Server
 * Action passes through it, so this is where the active account's access token
 * is renewed shortly before it expires.
 *
 * The rotated cookie is written to the forwarded request (so this render's
 * cookies() already sees the new token) and returned for the caller to set on
 * the response (so the browser stores it). Never throws: on any problem the
 * request goes on with the cookie it came with.
 */

import type { NextRequest } from 'next/server';
import { applyCookieChanges, sessionCookieChanges } from './session-cookie';
import { readSessionValue } from './session-cookie';
import type { SessionData } from './session-manager';
import { applyKnownRotations, refreshAccountInSession, shouldRefresh, type RefreshOptions } from './token-refresh';
import { isWebTokenRevoked, type RevocationKv } from './token-revocation';

export interface MiddlewareRefreshOptions extends RefreshOptions {
  revocationKv?: RevocationKv | null;
}

/** The new session cookie value when it changed, otherwise null. */
export async function refreshSessionCookie(request: NextRequest, options: MiddlewareRefreshOptions = {}): Promise<Map<string, string | null> | null> {
  try {
    // The session may be split across al_ummah_session(.N) (several accounts)
    const raw = readSessionValue(request.cookies);
    if (!raw) return null;

    const data = JSON.parse(raw) as SessionData;
    if (!data?.accounts || typeof data.accounts !== 'object') return null;

    const now = (options.now ?? Date.now)();
    // The tokens as the browser sent them, before any rotation replaces them: a
    // sign-out revokes those (by hash when a token has no sid), so a newer
    // generation never outlives them. Both are checked before anything is written.
    const readTokens = new Map(Object.entries(data.accounts)
      .filter(([, account]) => typeof account?.accessToken === 'string')
      .map(([userId, account]) => [userId, account.accessToken]));
    let changed = applyKnownRotations(data, now);

    const isRevoked = (accessToken: string, userId: string) =>
      isWebTokenRevoked(accessToken, userId, { kv: options.revocationKv, now });
    /** Revoked in any generation: the token now or the one read. */
    const accountRevoked = async (userId: string, account: SessionData['accounts'][string]) => {
      const owner = account.userId || userId;
      const tokens = new Set([account.accessToken, readTokens.get(userId)].filter((t): t is string => !!t));
      return (await Promise.all([...tokens].map((token) => isRevoked(token, owner)))).some(Boolean);
    };

    const active = data.accounts[data.activeUserId];
    if (active && !active.needsSignIn && (await accountRevoked(data.activeUserId, active))) {
      // Signed out: nothing to refresh, and nothing written back (not even a
      // rotation applied above). This request's cookie can predate a sign-out
      // the browser already stored; writing it would bring the signed-out
      // account back. SessionManager drops it on its next read.
      return null;
    }
    if (active && shouldRefresh(active, now)) {
      const result = await refreshAccountInSession(data, data.activeUserId, options);
      if (result === 'refreshed' || result === 'needs-sign-in') changed = true;
    }

    if (!changed) return null;

    // Right before writing, check every account again (the active one too,
    // needsSignIn or not): one may have been signed out while /token was in
    // flight. A revoked active account means no write at all; another revoked
    // account is left out of the cookie.
    const entries = Object.entries(data.accounts);
    const flags = await Promise.all(entries.map(([userId, account]) => accountRevoked(userId, account)));
    for (const [i, [userId]] of entries.entries()) {
      if (!flags[i]) continue;
      if (userId === data.activeUserId) return null;
      delete data.accounts[userId];
    }

    const changes = sessionCookieChanges(request.cookies, data);
    // Updates the request's Cookie header, which the forwarded request copies
    applyCookieChanges(request.cookies, changes);
    return changes;
  } catch {
    return null;
  }
}
