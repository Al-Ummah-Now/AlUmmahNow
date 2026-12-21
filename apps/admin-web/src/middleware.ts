/**
 * Refreshes the admin session's access token ahead of expiry on every
 * authenticated route (see lib/session-middleware.ts for why this has to
 * happen here rather than during the page render).
 */
import { staleDeploymentResponse } from '@al-ummah/shared-types';
import { NextResponse, type NextRequest } from 'next/server';
import { legacyRoute } from './lib/legacy-routes';
import { refreshSessionMiddleware } from './lib/session-middleware';
import { isAdminTokenRevoked } from './lib/token-revocation';
import type { VerifyToken } from './lib/verified-refresh';
import { perTenant } from '@al-ummah/shared-types/per-tenant';

const verifier = perTenant<VerifyToken | null>(() => null);
/** The auth client is loaded when the first refreshed token is verified. */
const verify: VerifyToken = async (accessToken) => {
  verifier.value ??= (await import('./lib/auth-client')).adminAuth((message, fields) => console.warn(message, fields)).verifyAccessToken;
  return verifier.value(accessToken);
};

export function middleware(request: NextRequest) {
  const stale = staleDeploymentResponse(request, process.env.NEXT_DEPLOYMENT_ID);
  if (stale) return new NextResponse(stale.body, stale);
  if (/^\/(?:login|access-denied)/.test(request.nextUrl.pathname)) return NextResponse.next();
  // An old admin URL (the media, analytics and operations pages were regrouped on 2026-12-01) goes to its new place
  // in one hop, before anything else; the new page then refreshes the session as usual
  const moved = legacyRoute(request.nextUrl.pathname, request.nextUrl.searchParams);
  if (moved) return NextResponse.redirect(new URL(moved, request.nextUrl), 307);
  return refreshSessionMiddleware(request, { issuer: process.env.Issuer, verify, isRevoked: isAdminTokenRevoked });
}

export const config = {
  // Every page that needs an admin session, so every one of them is refreshed
  // here, where the rotated pair can be stored (AW-1). A page missing from a
  // hand-written list (as /site-theme was) refreshed during its render and
  // signed the admin out a minute later. /login and /access-denied only check
  // deployment skew. The API, auth routes and assets bypass middleware.
  matcher: ['/((?!api/|_next/|favicon\\.ico|.*\\.[a-zA-Z0-9]+$).*)'],
};
