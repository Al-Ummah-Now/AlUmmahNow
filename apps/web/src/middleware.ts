/**
 * Next.js Middleware for Content Security Policy and Locale Routing
 *
 * Features:
 * - Nonce-based Content Security Policy (CSP) headers (see lib/security/csp.ts)
 * - Locale validation based on LOCALES config (supports any locale with isSupported: true)
 * - Automatic redirect of unsupported locales to default locale
 * - RTL/LTR direction headers
 * - Video.js CDN whitelisting
 * - Bunny CDN media source allowance
 * - WebSocket secure connection support
 * - Development vs production configuration
 * - Access-token refresh ahead of expiry (see lib/auth/middleware-refresh.ts)
 */

import { staleDeploymentResponse } from '@al-ummah/shared-types';
import { LOCALE_REDIRECT_HEADERS, rootLocale, rootLocaleRedirect } from '@/lib/seo/root-locale';
import { NextResponse } from 'next/server';
import type { NextFetchEvent, NextRequest } from 'next/server';
import { recordServerVisit } from '@/lib/analytics/site-visit';
import {
  getValidLocale,
  getTextDirection,
  getSupportedLocaleCodes,
} from '@/lib/i18n/utils';
import { DEFAULT_LOCALE, LOCALE_REQUEST_HEADER } from '@/lib/i18n/locales';
import {
  buildContentSecurityPolicy,
  EMBED_SECURITY_HEADERS,
  generateNonce,
  SECURITY_HEADERS,
} from '@/lib/security/csp';
import { EMBED_REQUEST_HEADER, isEmbedPath, isFeedPath, isOEmbedPath, isShareImagePath, isStudioDownloadPath, isXStreamPath } from '@/lib/embed/routes';
import { parseEmbedLang } from '@/lib/embed/params';
import { NONCE_HEADER } from '@/lib/security/nonce-header';
import { CHANNEL_ROUTE_HEADER, channelRouteOf, handleRewritePath, legacyHandlePath } from '@/lib/channel-url';
import { PROFILE_X_ROBOTS, legacyUserProfilePath, userProfileRewritePath } from '@/lib/user-url';
import { refreshSessionCookie } from '@/lib/auth/middleware-refresh';
import { applyCookieChanges, sessionCookieOptions } from '@/lib/auth/session-cookie';
import { adminReviewUrl } from '@/lib/notifications/admin-review';
import { PAGE_PATH_HEADER, pagePathOf } from '@/lib/seo/page-address';
import { isProductionDeployment, legacyWatchRedirect, robotsHeaderFor } from '@/lib/seo/robots';

/**
 * Build the CSP for this request. In production a fresh nonce is generated per
 * request; Next.js reads it from the request's Content-Security-Policy header
 * and applies it to every script it renders.
 */
function createCsp(isDevelopment: boolean, embed = false, insecureOrigin = false): { csp: string; nonce?: string } {
  const nonce = isDevelopment ? undefined : generateNonce();
  const csp = buildContentSecurityPolicy({
    isDevelopment,
    insecureOrigin,
    nonce,
    frameAncestors: embed ? '*' : "'none'",
    env: {
      apiUrl: process.env.API_URL || process.env.NEXT_PUBLIC_API_URL,
      websocketUrl: process.env.WEBSOCKET_URL || process.env.NEXT_PUBLIC_WEBSOCKET_URL,
      bunnyPullZone: process.env.NEXT_PUBLIC_BUNNY_PULL_ZONE_URL,
      mediaHost: process.env.MEDIA_PUBLIC_HOST,
      authUrl: process.env.OPENAUTH_ISSUER || process.env.Issuer,
    },
  });
  return { csp, nonce };
}

/**
 * Continue the request with the CSP (and nonce) visible to server rendering,
 * and attach CSP + security headers to the response.
 */
function nextWithSecurityHeaders(request: NextRequest, isDevelopment: boolean, locale?: string, rewriteTo?: URL, embed = false): NextResponse {
  const { csp, nonce } = createCsp(isDevelopment, embed, request.nextUrl.protocol === 'http:');
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', csp);
  if (nonce) requestHeaders.set(NONCE_HEADER, nonce);
  // Only the middleware decides what is an embed frame (the root layout renders
  // the minimal shell for it); never trust the header from the client.
  if (embed) requestHeaders.set(EMBED_REQUEST_HEADER, '1');
  else requestHeaders.delete(EMBED_REQUEST_HEADER);
  // Forward the locale so the root layout can render <html lang dir> for it
  if (locale) requestHeaders.set(LOCALE_REQUEST_HEADER, locale);
  // The page's own path for its og:url: as asked for, not the internal rewrite (never from the client)
  requestHeaders.set(PAGE_PATH_HEADER, pagePathOf(request.nextUrl.pathname));
  // The channel this page renders, so the first HTML is in the channel's design (never from the client)
  const channelRoute = channelRouteOf((rewriteTo ?? request.nextUrl).pathname);
  if (channelRoute) requestHeaders.set(CHANNEL_ROUTE_HEADER, channelRoute);
  else requestHeaders.delete(CHANNEL_ROUTE_HEADER);

  const response = rewriteTo
    ? NextResponse.rewrite(rewriteTo, { request: { headers: requestHeaders } })
    : NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  Object.entries(embed ? EMBED_SECURITY_HEADERS : SECURITY_HEADERS).forEach(([header, value]) => {
    response.headers.set(header, value);
  });
  if (isDevelopment) {
    response.headers.set('X-CSP-Debug', 'development-mode');
    response.headers.set('X-Security-Headers', 'enabled');
  }
  return response;
}

/**
 * Refreshes the session's access token when it is about to expire, then routes
 * the request. The rotated cookie goes on the forwarded request (inside
 * refreshSessionCookie, before routeRequest copies the request headers) so this
 * render uses the new token, and on the response so the browser keeps it.
 */
export async function middleware(request: NextRequest, event?: NextFetchEvent) {
  const stale = staleDeploymentResponse(request, process.env.NEXT_DEPLOYMENT_ID);
  if (stale) return new NextResponse(stale.body, stale);
  // Where a visit starts and where it came from, counted here (cookieless, D-SEO-9; lib/analytics/site-visit.ts)
  if (event) recordServerVisit(request, (p) => event.waitUntil(p));
  const refreshedSession = await refreshSessionCookie(request);
  const response = routeRequest(request);
  // Crawler rules (lib/seo/robots.ts): every page of a non-production deployment, and the
  // viewer-only pages of production, are noindex
  const robots = robotsHeaderFor(request.nextUrl.pathname, isProductionDeployment(process.env.NEXTJS_ENV, request.headers.get('host')));
  if (robots) response.headers.set('X-Robots-Tag', robots);
  if (refreshedSession) {
    applyCookieChanges(response.cookies, refreshedSession, sessionCookieOptions(request.headers.get('host')));
  }
  return response;
}

/**
 * Locale validation and security headers
 */
function routeRequest(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;

  // Determine environment
  const isDevelopment = process.env.NODE_ENV === 'development';

  // Root path: deployed, worker.ts answers it before Next runs; this covers `next dev` and `next start`
  // with the same rule. Next's middleware wants an absolute Location (a relative one throws "Invalid URL"
  // there and the visitor stays on a blank `/`), so it is resolved against the request here.
  const root = rootLocaleRedirect(request);
  if (root) {
    const redirect = NextResponse.redirect(new URL(root.headers.get('Location') ?? `/${DEFAULT_LOCALE}`, request.url), root.status);
    for (const name of ['Cache-Control', 'Vary']) {
      const value = root.headers.get(name);
      if (value) redirect.headers.set(name, value);
    }
    return redirect;
  }

  // The old watch URL (/<locale>/video?vid=<id>) moved for good to /<locale>/video/<id>
  const unprefixedWatch = pathname === '/video' || pathname === '/video/';
  const legacyWatch = legacyWatchRedirect(pathname, request.nextUrl.searchParams, unprefixedWatch ? rootLocale(request) : DEFAULT_LOCALE);
  if (legacyWatch) {
    return NextResponse.redirect(new URL(legacyWatch, request.url), {
      status: 301,
      headers: unprefixedWatch ? LOCALE_REDIRECT_HEADERS : undefined,
    });
  }

  // A reviewer's notification: the held item's page is on the admin site
  const review = adminReviewUrl(pathname, request.headers.get('host'));
  if (review) return NextResponse.redirect(review, { status: 307, headers: { 'Cache-Control': 'private, no-store' } });

  // oEmbed endpoint (route handler with its own CORS/caching headers): no locale redirect
  if (isOEmbedPath(pathname)) {
    return NextResponse.next();
  }

  // Stable share images (route handler with its own caching headers): no locale redirect
  if (isShareImagePath(pathname) || isFeedPath(pathname) || isStudioDownloadPath(pathname) || isXStreamPath(pathname)) {
    return NextResponse.next();
  }

  // Embed frames (docs/embeds): frameable by any origin, minimal shell, ?lang= locale
  if (isEmbedPath(pathname)) {
    const locale = parseEmbedLang(request.nextUrl.searchParams.get('lang'));
    const response = nextWithSecurityHeaders(request, isDevelopment, locale, undefined, true);
    response.headers.set('X-Locale', locale);
    response.headers.set('X-Text-Direction', getTextDirection(locale));
    return response;
  }

  // /{locale}/c/{handle} opened directly: the channel's URL is /{locale}/@{handle} (the @ form is
  // rewritten to /c/ below, internally, so this only sees direct requests)
  const legacyHandle = legacyHandlePath(pathname);
  if (legacyHandle) {
    const target = new URL(legacyHandle, request.url);
    target.search = request.nextUrl.search;
    return NextResponse.redirect(target, 301);
  }

  // Public profiles (Story 29.5): /{locale}/u/{handle} opened directly 301s to /{locale}/u/@{handle};
  // the @ form is rewritten to /u/{handle} (handles may contain `.`, so before the static-file check).
  // Never indexed (owner, 2026-11-14: "searching users? nope"), on the page and on the redirect
  const legacyProfile = legacyUserProfilePath(pathname);
  if (legacyProfile) {
    const target = new URL(legacyProfile, request.url);
    target.search = request.nextUrl.search;
    const redirect = NextResponse.redirect(target, 301);
    redirect.headers.set('X-Robots-Tag', PROFILE_X_ROBOTS);
    return redirect;
  }
  const profileRoute = userProfileRewritePath(pathname);
  if (profileRoute && getSupportedLocaleCodes().includes(profileRoute.locale)) {
    const target = request.nextUrl.clone();
    target.pathname = profileRoute.path;
    const response = nextWithSecurityHeaders(request, isDevelopment, profileRoute.locale, target);
    response.headers.set('X-Locale', profileRoute.locale);
    response.headers.set('X-Text-Direction', getTextDirection(profileRoute.locale));
    response.headers.set('X-Robots-Tag', PROFILE_X_ROBOTS);
    return response;
  }

  // Channel @handle URLs (Story 29.1): handles may contain `.`, so this runs
  // before the static-file heuristic below
  const handleRoute = handleRewritePath(pathname);
  if (handleRoute && getSupportedLocaleCodes().includes(handleRoute.locale)) {
    const target = request.nextUrl.clone();
    target.pathname = handleRoute.path;
    const response = nextWithSecurityHeaders(request, isDevelopment, handleRoute.locale, target);
    response.headers.set('X-Locale', handleRoute.locale);
    response.headers.set('X-Text-Direction', getTextDirection(handleRoute.locale));
    return response;
  }

  // Handle locale routes
  // Check if the first path segment is a locale code
  const localeMatch = pathname.match(/^\/([^\/]+)/);

  if (localeMatch) {
    const potentialLocale = localeMatch[1];
    const supportedLocaleCodes = getSupportedLocaleCodes();

    // Skip Next.js internals (_next), API routes (api), and static files
    const isNextInternal = potentialLocale.startsWith('_next');
    const isApiRoute = potentialLocale === 'api';
    // (/{locale}/c/{handle} paths may contain dots but are pages)
    const isPublicFile = potentialLocale === 'public' || (pathname.includes('.') && !/^\/[a-z]{2}\/c\//.test(pathname));

    if (!isNextInternal && !isApiRoute && !isPublicFile) {
      // Check if this looks like a locale code (2 letters)
      if (potentialLocale.length === 2) {
        // Check if the locale is supported
        if (supportedLocaleCodes.includes(potentialLocale)) {
          // Valid supported locale - continue processing with CSP + security headers
          const direction = getTextDirection(potentialLocale);
          const response = nextWithSecurityHeaders(request, isDevelopment, potentialLocale);

          // Add locale and direction headers for the response
          response.headers.set('X-Locale', potentialLocale);
          response.headers.set('X-Text-Direction', direction);

          return response;
        } else {
          // Looks like a locale code but not supported - redirect to default locale
          const defaultLocale = getValidLocale(potentialLocale);
          const redirectPath = pathname.replace(`/${potentialLocale}`, `/${defaultLocale}`);

          return NextResponse.redirect(new URL(redirectPath, request.url));
        }
      } else {
        // No locale prefix (e.g. /video?vid=..., /does-not-exist). Every page
        // lives under /[locale], so send it there: real pages keep working and
        // unknown ones get the localized 404 with a real 404 status instead of
        // the [locale] layout's notFound() answering 200 (soft 404).
        const preferredLocale = rootLocale(request);
        const target = new URL(`/${preferredLocale}${pathname}`, request.url);
        target.search = request.nextUrl.search;
        return NextResponse.redirect(target, { status: 307, headers: LOCALE_REDIRECT_HEADERS });
      }
    }
  }

  // Default response for all other routes
  return nextWithSecurityHeaders(request, isDevelopment);
}

/**
 * Configure middleware to run on specific paths
 * Excludes API routes, static files, and Next.js internals
 */
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api (API routes)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder
     */
    '/((?!api|_next/static|_next/image|favicon.ico|public).*)',
  ],
};
