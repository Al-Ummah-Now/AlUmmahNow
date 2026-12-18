/**
 * What the sign-in callback does when this browser has no attempt for the returned state
 * (#2200). Nothing is exchanged in any case, so login CSRF stays out: the code in the URL is
 * dropped. A person is sent through a fresh sign-in instead of an error page; the auth server
 * usually still has their session and answers at once.
 */
import type { AttemptRefusal } from './oauth-state';
import { callbackErrorDestination } from './silent-sign-in';

export type RefusalOutcome = 'restart' | 'back' | 'error';

const RESTARTABLE: ReadonlySet<AttemptRefusal> = new Set(['no_attempt', 'other_attempts_only', 'attempt_unreadable']);

/** Crawlers and link previews (a callback URL pasted into a chat): never sent into a sign-in. */
const AUTOMATED = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|slack|curl|wget|python-requests/i;

export function isAutomatedAgent(userAgent: string | null | undefined): boolean {
  return !userAgent || AUTOMATED.test(userAgent);
}

/** Start sign-in again; `restart=1` marks the new attempt so a second refusal never loops. */
export function restartSignInPath(locale: string): string {
  return `/api/auth/login?${new URLSearchParams({ locale, restart: '1' }).toString()}`;
}

export function refusedCallback(input: {
  reason: AttemptRefusal;
  code: string | null;
  authError: string | null;
  locale: string;
  /** Sec-Fetch-Mode of the request (null when the browser sends none). */
  fetchMode: string | null;
  userAgent: string | null;
}): { outcome: RefusalOutcome; path: string } {
  const error = callbackErrorDestination({ error: input.authError ?? 'state_mismatch', silent: false, returnPath: null, locale: input.locale });
  const answered = (path: string) => ({ outcome: (path.endsWith('/auth/error') ? 'error' : 'back') as RefusalOutcome, path });
  // The auth server answered with an error (a silent attempt's login_required goes back to the
  // site anonymous); there is no sign-in to finish
  if (input.authError || !input.code) return answered(error);
  // Only a state our own sign-in could have made is restarted: no or a malformed state is not
  // the auth server's answer, and a sign-in restarted once already whose cookie is gone again
  // means this browser does not keep it
  if (!RESTARTABLE.has(input.reason)) return answered(error);
  // Only a person's own page load is sent into a sign-in
  if ((input.fetchMode && input.fetchMode !== 'navigate') || isAutomatedAgent(input.userAgent)) return answered(error);
  return { outcome: 'restart', path: restartSignInPath(input.locale) };
}
