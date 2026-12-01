import { type NextRequest, NextResponse } from 'next/server';
import { getOpenAuthClient } from '@/lib/auth/openauth-client';
import { withAuthorizeLocale } from '@/lib/auth/authorize-locale';
import { isLocaleSupported } from '@/lib/i18n/utils';
import { DEFAULT_LOCALE } from '@/lib/i18n/locales';
import { parsePrompt, safeReturnPath } from '@/lib/auth/silent-sign-in';
import { newStateNonce, oauthAttemptCookie, withState } from '@/lib/auth/oauth-state';
import { isLocalHostHeader } from '@/lib/security/safe-input';

/**
 * GET /api/auth/login?prompt=none|login&return=/en/watch/...&locale=en
 *
 * Starts a sign-in from the browser without a form post: the silent sign-in
 * of the client probe and of account switching (prompt=none: the auth server
 * answers with a code for its active account, or error=login_required, never
 * with UI). The return path and whether the attempt is silent travel to the
 * callback in short-lived cookies, because redirect_uri must stay
 * byte-identical at /authorize and /token.
 */
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const prompt = parsePrompt(url.searchParams.get('prompt'));
  const localeParam = url.searchParams.get('locale');
  const locale = localeParam && isLocaleSupported(localeParam) ? localeParam : DEFAULT_LOCALE;
  const returnPath = safeReturnPath(url.searchParams.get('return'));

  const host = req.headers.get('host') ?? url.host;
  const protocol = isLocalHostHeader(host) ? 'http' : 'https';
  const { url: authorizeUrl, challenge } = await getOpenAuthClient().authorize(`${protocol}://${host}/api/callback`, 'code', { pkce: true });
  // Bind the callback to this browser (login CSRF). restart=1: the callback found no attempt and
  // started over (#2200); the marked nonce stops it from restarting a second time
  const nonce = newStateNonce(url.searchParams.get('restart') === '1');
  const target = new URL(withAuthorizeLocale(withState(authorizeUrl, nonce), locale));
  if (prompt) target.searchParams.set('prompt', prompt);

  const response = NextResponse.redirect(target.toString(), 302);
  const attempt = oauthAttemptCookie(nonce, {
    callback: 'sign-in',
    locale,
    returnPath,
    silent: prompt === 'none',
    verifier: challenge?.verifier,
  }, protocol === 'https');
  response.cookies.set(attempt.name, attempt.value, attempt.options);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
