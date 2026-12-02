import { type NextRequest, NextResponse } from 'next/server';
import { SIGN_IN_COOKIES, startSingleSignOut } from '@/lib/single-sign-out';
import { logger } from '@/lib/logger';
import { isSignOutMaintenanceActive, refreshTokensOf, revokeTokensOnSignOut } from '@/lib/revoke-on-sign-out';

/**
 * "Log out": clear admin's session, then end the shared sign-in on the auth
 * server, which signs out of every other app and comes back to this app's
 * home page (single sign-out, #295).
 */
export async function POST(request: NextRequest) {
  if (await isSignOutMaintenanceActive()) {
    return NextResponse.json(
      { success: false, code: 'maintenance', error: 'Al Ummah Now is undergoing maintenance. Please try again shortly.' },
      { status: 503, headers: { 'Retry-After': '120', 'Cache-Control': 'no-store' } },
    );
  }
  const origin = new URL(request.url).origin;
  // The cookie is cleared below; a copy of it must not keep working
  await revokeTokensOnSignOut(refreshTokensOf(request.cookies));
  // 303 so the browser follows with a GET; the default 307 would re-POST
  // the logout form body to the auth server.
  const response = NextResponse.redirect(startSingleSignOut(process.env.Issuer!, `${origin}/`), 303);
  for (const name of SIGN_IN_COOKIES) response.cookies.delete(name);
  response.headers.set('Cache-Control', 'no-store');
  logger.debug('[auth] Admin logged out, starting single sign-out');
  return response;
}
