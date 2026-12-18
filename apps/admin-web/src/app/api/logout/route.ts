import { type NextRequest, NextResponse } from 'next/server';
import { SIGN_IN_COOKIES, startSingleSignOut } from '@/lib/single-sign-out';
import { logger } from '@/lib/logger';
import { refreshTokensOf, revokeTokensOnSignOut } from '@/lib/revoke-on-sign-out';

/**
 * "Log out": clear admin's session, then end the shared sign-in on the auth
 * server, which signs out of every other app and comes back to this app's
 * home page (single sign-out, #295).
 */
export async function POST(request: NextRequest) {
  const origin = new URL(request.url).origin;
  // The cookie is cleared below; a copy of it must not keep working
  if ((await revokeTokensOnSignOut(refreshTokensOf(request.cookies))) === false) {
    return NextResponse.json(
      { error: 'Service temporarily unavailable for maintenance', code: 'maintenance' },
      {
        status: 503,
        headers: {
          'Retry-After': '120',
          'Cache-Control': 'no-store',
          'X-Error-Expected': 'maintenance',
        },
      },
    );
  }
  const redirectUrl = startSingleSignOut(process.env.Issuer!, `${origin}/`);
  const wantsJson = request.headers.get('accept')?.includes('application/json');
  // 303 so native form submissions follow with a GET; JSON callers read redirectUrl directly so they can surface 503 maintenance inline.
  const response = wantsJson
    ? NextResponse.json({ redirectUrl }, { status: 200 })
    : NextResponse.redirect(redirectUrl, 303);
  for (const name of SIGN_IN_COOKIES) response.cookies.delete(name);
  response.headers.set('Cache-Control', 'no-store');
  logger.debug('[auth] Admin logged out, starting single sign-out');
  return response;
}
