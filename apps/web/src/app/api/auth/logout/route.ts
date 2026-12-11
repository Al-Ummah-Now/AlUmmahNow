import { type NextRequest, NextResponse } from "next/server"
import { SIGN_IN_COOKIES, singleSignOutNext } from "@/lib/auth/single-sign-out"
import {
  LEGACY_RETIRED_COOKIE,
  legacyRetiredCookieOptions,
  presentSessionCookieNames,
  readAllRevocableAccounts,
  SESSION_COOKIE_NAME,
} from "@/lib/auth/session-cookie"
import { revokeTokensOnSignOut, type RevocableTokens } from "@/lib/auth/revoke-on-sign-out"
import { forgetRotations } from "@/lib/auth/token-refresh"

function storedAccounts(request: NextRequest): RevocableTokens[] {
  const out: RevocableTokens[] = [];
  try {
    out.push(...readAllRevocableAccounts(request.cookies))
  } catch {
    // ignore malformed session cookie
  }
  const legacyAccess = request.cookies.get("access_token")?.value
  const legacyRefresh = request.cookies.get("refresh_token")?.value
  if (legacyAccess || legacyRefresh) {
    out.push({ userId: "", accessToken: legacyAccess, refreshToken: legacyRefresh ?? "" })
  }
  return out
}

/**
 * Front-channel logout: the auth server sends the browser here while it signs
 * the user out of every app. Clears this app's sign-in and goes on with the
 * chain (or starts it, when opened directly).
 */
export async function GET(request: NextRequest) {
  const accounts = storedAccounts(request)
  if ((await revokeTokensOnSignOut(accounts)) === false) {
    return NextResponse.json(
      { error: "Service temporarily unavailable for maintenance", code: "maintenance" },
      {
        status: 503,
        headers: {
          "Retry-After": "120",
          "Cache-Control": "no-store",
          "X-Error-Expected": "maintenance",
        },
      },
    )
  }
  for (const account of accounts) if (account.userId) forgetRotations(account.userId)
  const url = new URL(request.url)
  const response = NextResponse.redirect(
    singleSignOutNext(process.env.Issuer!, url.searchParams, url.origin),
    302,
  )
  // Every account's session chunk (al_ummah_session.N), not only the first
  const hadLegacy = request.cookies.get(SESSION_COOKIE_NAME) !== undefined
  for (const name of new Set([...SIGN_IN_COOKIES, ...presentSessionCookieNames(request.cookies)])) response.cookies.delete(name)
  if (hadLegacy) response.cookies.set(LEGACY_RETIRED_COOKIE, "1", legacyRetiredCookieOptions(request.headers.get("host")))
  response.headers.set("Cache-Control", "no-store")
  return response
}
