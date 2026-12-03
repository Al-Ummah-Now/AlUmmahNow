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
import { presentSessionCookieNames, readSessionValue, writeSessionValue } from './session-cookie';
import type { SessionData } from './session-manager';
import { applyKnownRotations, refreshAccountInSession, shouldRefresh, type RefreshOptions } from './token-refresh';
import { isWebTokenRevoked, type RevocationKv } from './token-revocation';

export interface MiddlewareRefreshOptions extends RefreshOptions {
  revocationKv?: RevocationKv | null;
}

/** The new session cookie value when it changed, otherwise null. */
export async function refreshSessionCookie(request: NextRequest, options: MiddlewareRefreshOptions = {}): Promise<string | null> {
  try {
    // The session may be split across al_ummah_session(.N) (several accounts)
    const raw = readSessionValue(request.cookies);
    if (!raw) return null;

    const data = JSON.parse(raw) as SessionData;
    if (!data?.accounts || typeof data.accounts !== 'object') return null;

    const now = (options.now ?? Date.now)();
    let changed = applyKnownRotations(data, now);

    const isRevoked = (accessToken: string, userId: string) =>
      isWebTokenRevoked(accessToken, userId, { kv: options.revocationKv, now });

    const active = data.accounts[data.activeUserId];
    if (active && !active.needsSignIn && (await isRevoked(active.accessToken, active.userId))) {
      // Signed out: nothing to refresh, and nothing written back (not even a
      // rotation applied above). This request's cookie can predate a sign-out
      // the browser already stored; writing it would bring the signed-out
      // account back. SessionManager drops it on its next read.
      return null;
    }
    // The tokens as read, checked again below with the refreshed ones
    const readTokens = new Map(Object.entries(data.accounts).map(([userId, account]) => [userId, account.accessToken]));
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
    const flags = await Promise.all(entries.map(async ([userId, account]) => {
      const read = readTokens.get(userId);
      const checks = [isRevoked(account.accessToken, account.userId || userId)];
      if (read && read !== account.accessToken) checks.push(isRevoked(read, account.userId || userId));
      return (await Promise.all(checks)).some(Boolean);
    }));
    for (const [i, [userId]] of entries.entries()) {
      if (!flags[i]) continue;
      if (userId === data.activeUserId) return null;
      delete data.accounts[userId];
    }

    const value = JSON.stringify(data);
    // Updates the request's Cookie header, which the forwarded request copies
    writeSessionValue(request.cookies, value, presentSessionCookieNames(request.cookies), false);
    return value;
  } catch {
    return null;
  }
}
