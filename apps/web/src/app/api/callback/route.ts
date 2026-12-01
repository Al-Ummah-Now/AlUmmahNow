import { setTokens } from "@/lib/auth"
import { type NextRequest, NextResponse } from "next/server"
import { getClient } from "@/lib/actions";
import { getProfileCreationPath } from "@/lib/profile-helpers";
import { User } from "@/interfaces";
import { logger } from '@/lib/logger-server';
import { isLocaleSupported } from '@/lib/i18n/utils';
import { DEFAULT_LOCALE } from '@/lib/i18n/locales';
import { cookies as getCookies } from "next/headers";
import {
  callbackErrorDestination,
  sameOriginUrl,
  successDestination,
} from '@/lib/auth/silent-sign-in';
import { diagnoseMissingAttempt, readOAuthAttempt } from '@/lib/auth/oauth-state';
import { refusedCallback } from '@/lib/auth/callback-refusal';
import { rootLocale } from '@/lib/seo/root-locale';

/** The attempt cookie lived ten minutes before #2200; longer attempts were refused then. */
const SLOW_ATTEMPT_SECONDS = 600;

function refererHost(referer: string | null): string | null {
  if (!referer) return null;
  try {
    return new URL(referer).host;
  } catch {
    return null;
  }
}

// Discriminated union type for clearer type safety
type ValidationResult =
  | { success: true; user?: User }
  | { success: false; error: Error };

async function validate(code: string | null, url: URL, verifier?: string): Promise<ValidationResult> {
  logger.debug("[code]", code)
  logger.debug("[url]", url)

  const client = await getClient();

  // Must be the exact redirect_uri sent to authorize (#209). login() now sends
  // the bare callback and keeps the locale in the attempt cookie, but an
  // authorize started by an older build carries ?locale= in redirect_uri; the
  // issuer rejects the code when they differ.
  const locale = url.searchParams.get("locale");
  const redirectUri = `${url.origin}/api/callback${locale ? `?locale=${encodeURIComponent(locale)}` : ""}`;
  const exchanged = await client.exchange(code!, redirectUri, verifier);
  logger.debug("[exchanged]", exchanged)
  if (exchanged.err == false) {
    // Extract user info from the access token
    // NOTE: This is a simple JWT payload extraction without signature validation.
    // The token has already been validated by the OpenAuth client.exchange() call above.
    // For production use, consider using a JWT library (e.g., jose, jsonwebtoken) that
    // validates the token signature before extracting the payload for enhanced security.
    let user: User | undefined;
    try {
      const payload = JSON.parse(atob(exchanged.tokens.access.split('.')[1]));
      if (payload.type === "user" && payload.properties) {
        user = payload.properties as User;
      }
    } catch (error) {
      logger.error("Error extracting user from token", error);
    }

    // Try to save to SessionManager (new multi-account system)
    try {
      const { SessionManager } = await import("@/lib/auth/session-manager");

      if (user) {
        // OpenAuth JWT only includes id and email (see subjects.ts)
        // displayName, createdAt, updatedAt come from the API profile, not the JWT
        await SessionManager.addAccount(
          {
            accessToken: exchanged.tokens.access,
            refreshToken: exchanged.tokens.refresh,
            expiresIn: exchanged.tokens.expiresIn,
          },
          {
            id: user.id,
            email: user.email,
            displayName: user.email, // Use email as fallback, profile API will provide actual displayName
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
        );
        logger.debug("[OAuth Callback] Saved to SessionManager:", user.id);
      }
    } catch (_sessionError) {
      logger.debug("[OAuth Callback] SessionManager not available, using legacy cookies");
      // Fall back to legacy cookie storage
      await setTokens(exchanged.tokens.access, exchanged.tokens.refresh);
    }

    return {
      success: true,
      user
    };
  }
  return { success: false, error: exchanged.err };
}

/** Whether this browser already has an active session (a repeated callback after a good one). */
async function alreadySignedIn(): Promise<boolean> {
  try {
    const { SessionManager } = await import("@/lib/auth/session-manager");
    return !!(await SessionManager.getActiveSession())?.accessToken;
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {

  const url = new URL(req.url);
  const code = url.searchParams.get("code");

  const attempt = readOAuthAttempt(req.cookies, url.searchParams.get("state"), 'sign-in');
  const localeParam = url.searchParams.get("locale") ?? attempt?.locale;
  const locale = localeParam && isLocaleSupported(localeParam) ? localeParam : DEFAULT_LOCALE;

  const returnPath = attempt?.returnPath ?? null;
  const silent = attempt?.silent ?? false;
  if (!attempt) {
    // The same callback a second time (a page that opened it twice: 2026-11-19, the
    // after-sign-in passkey card's timer + Continue on a slow phone). The first one
    // already signed this browser in, so there is nothing wrong to show: go on as
    // signed in. Nothing is exchanged and no session changes, so login CSRF stays out.
    if (await alreadySignedIn()) {
      logger.info("[OAuth Callback] Repeated callback, browser already signed in", { hasState: url.searchParams.has("state") });
      return NextResponse.redirect(sameOriginUrl(successDestination(returnPath, locale), url.origin));
    }
    // Why, with no personal data (#2200), and a fresh sign-in instead of a dead end
    const state = url.searchParams.get("state");
    const diagnosis = diagnoseMissingAttempt(req.cookies, state);
    const authError = url.searchParams.get("error");
    const refusal = refusedCallback({
      reason: diagnosis.reason,
      code,
      authError,
      // No attempt, so no locale from it: the visitor's saved language, else their browser's
      locale: url.searchParams.get("locale") || !req.headers ? locale : rootLocale(req),
      fetchMode: req.headers?.get("sec-fetch-mode") ?? null,
      userAgent: req.headers?.get("user-agent") ?? null,
    });
    logger.warn("[OAuth Callback] Refused: state does not match this browser", {
      hasState: url.searchParams.has("state"),
      reason: diagnosis.reason,
      outcome: refusal.outcome,
      attemptCookies: diagnosis.attemptCookies,
      legacyStateCookie: diagnosis.legacyStateCookie,
      hasCode: !!code,
      authError,
      fetchMode: req.headers?.get("sec-fetch-mode") ?? null,
      fetchSite: req.headers?.get("sec-fetch-site") ?? null,
      refererHost: refererHost(req.headers?.get("referer") ?? null),
    });
    const response = NextResponse.redirect(sameOriginUrl(refusal.path, url.origin));
    response.headers?.set("Cache-Control", "no-store");
    return response;
  }

  if (typeof attempt.at === "number") {
    const ageSeconds = Math.floor(Date.now() / 1000) - attempt.at;
    if (ageSeconds > SLOW_ATTEMPT_SECONDS) logger.info("[OAuth Callback] Slow sign-in attempt", { ageSeconds, silent });
  }

  const store = await getCookies();
  for (const cookie of attempt.clear) store.delete(cookie);

  // The auth server reports failures (cancelled sign-in, failed password
  // reset, ...) as ?error=...; with no code there is nothing to exchange.
  // A failed silent attempt (error=login_required) is not an error for the
  // visitor: back to the page, anonymous, no error page.
  const authError = url.searchParams.get("error");
  if (authError || !code) {
    logger.warn("[OAuth Callback] Sign-in returned without a code", {
      error: authError,
      silent,
      description: url.searchParams.get("error_description"),
    });
    return NextResponse.redirect(sameOriginUrl(callbackErrorDestination({ error: authError, silent, returnPath, locale }), url.origin));
  }

  const result = await validate(code, url, attempt.verifier);
  logger.debug("[result]", result)

  if (result.success) {
    // Check if user needs to create profile
    if (result.user) {
      const { checkProfileExists } = await import('@/lib/api/profiles-client');
      try {
        const profileExists = await checkProfileExists(result.user);
        if (!profileExists) {
          const profilePath = getProfileCreationPath(locale as 'en' | 'ar');
          logger.debug("Redirecting new user to profile creation", profilePath);
          return NextResponse.redirect(`${url.origin}${profilePath}`);
        }
      } catch (error) {
        logger.error('Error checking profile status:', error);
      }
    }

    // Back to the page the sign-in started from (or the locale's home). A full page load: the
    // header reads the new session on mount, so the URL carries no marker (successDestination)
    return NextResponse.redirect(sameOriginUrl(successDestination(returnPath, locale), url.origin));
  }
  // Error objects serialize to {}, so never answer with the raw error
  logger.error("[OAuth Callback] Code exchange failed", {
    error: result.error instanceof Error ? result.error.message : String(result.error),
  });
  if (silent) {
    // A silent attempt never shows an error page: back to the page, anonymous
    return NextResponse.redirect(sameOriginUrl(callbackErrorDestination({ error: null, silent, returnPath, locale }), url.origin));
  }
  return NextResponse.redirect(`${url.origin}/${locale}/auth/error`);

}