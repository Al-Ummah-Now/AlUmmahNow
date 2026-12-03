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

    const revoked = (account: SessionData['accounts'][string]) =>
      isWebTokenRevoked(account.accessToken, account.userId, { kv: options.revocationKv, now });

    const active = data.accounts[data.activeUserId];
    if (active && !active.needsSignIn && (await revoked(active))) {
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

    // Never write a revoked (signed-out) account back with the rest
    const others = Object.entries(data.accounts).filter(([userId]) => userId !== data.activeUserId);
    const flags = await Promise.all(others.map(([, account]) => revoked(account)));
    others.forEach(([userId], i) => {
      if (flags[i]) delete data.accounts[userId];
    });

    const value = JSON.stringify(data);
    // Updates the request's Cookie header, which the forwarded request copies
    writeSessionValue(request.cookies, value, presentSessionCookieNames(request.cookies), false);
    return value;
  } catch {
    return null;
  }
}
