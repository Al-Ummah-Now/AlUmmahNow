/**
 * The help panel's state lives in the URL (wiki AUN-ADMIN-HELP "Help beside the page"): ?help=<id> opens
 * the panel at a help page, ?help=<id>%23<anchor> at one of its sections, and an empty ?help= opens help
 * for the admin page underneath. Back closes it or goes to the help page before; a link can open it.
 *
 * Entries the panel pushes carry their depth in history.state, so closing goes back past every help page
 * the panel opened instead of leaving them on the Back stack.
 *
 * Each call passes only its own state, never window.history.state: the App Router syncs a pushState or
 * replaceState into useSearchParams only when the call does not carry its internal keys (`__NA`), which it
 * then copies over itself (the same rule as replaceListUrl in lib/list/params.ts).
 */
export const HELP_PARAM = 'help';

export type HelpTarget = { mode: 'closed' } | { mode: 'route' } | { mode: 'id'; id: string; anchor: string | null };

const ID = /^[A-Za-z0-9._-]{1,200}$/;
const ANCHOR = /^[A-Za-z0-9_-]{1,120}$/;

/** `hash`: the page's own #fragment, read for ?help=<id>#<anchor> links written by hand. */
export function parseHelpParam(value: string | null, hash = ''): HelpTarget {
  if (value === null) return { mode: 'closed' };
  const trimmed = value.trim();
  if (!trimmed) return { mode: 'route' };
  const [id, anchorIn] = trimmed.split('#', 2);
  if (!ID.test(id)) return { mode: 'route' };
  const fromHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const anchor = anchorIn ?? (fromHash || null);
  return { mode: 'id', id, anchor: anchor && ANCHOR.test(anchor) ? anchor : null };
}

export function helpParamValue(id: string, anchor: string | null = null): string {
  return anchor ? `${id}#${anchor}` : id;
}

/** The current address with ?help= set (or removed with null); the page's own #fragment is dropped while help is open. */
export function withHelpParam(href: string, value: string | null): string {
  const url = new URL(href);
  if (value === null) url.searchParams.delete(HELP_PARAM);
  else {
    url.searchParams.set(HELP_PARAM, value);
    url.hash = '';
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

const DEPTH_KEY = 'aunHelpDepth';

function depthNow(): number {
  const state = window.history.state as Record<string, unknown> | null;
  const depth = state?.[DEPTH_KEY];
  return typeof depth === 'number' && depth > 0 ? depth : 0;
}

/** Opens the panel (pushes a history entry, so Back closes it). */
export function openHelp(value: string) {
  window.history.pushState({ [DEPTH_KEY]: depthNow() + 1 }, '', withHelpParam(window.location.href, value));
}

/** Shows another page in the open panel without a new entry (the help for this page, resolved to its id). */
export function replaceHelp(value: string) {
  const depth = depthNow();
  window.history.replaceState(depth ? { [DEPTH_KEY]: depth } : null, '', withHelpParam(window.location.href, value));
}

/** How many entries back the panel can go within itself. */
export function helpDepth(): number {
  return depthNow();
}

/** Go back past panel entries, then remove help from a shared link at the landing entry. */
export function closeHelp() {
  const stripHelp = () => {
    if (new URL(window.location.href).searchParams.has(HELP_PARAM)) {
      window.history.replaceState(null, '', withHelpParam(window.location.href, null));
    }
  };
  const depth = depthNow();
  if (!depth) return stripHelp();
  window.addEventListener('popstate', stripHelp, { once: true });
  window.history.go(-depth);
}

export function toggleHelp(rememberOpener: () => void) {
  if (new URL(window.location.href).searchParams.has(HELP_PARAM)) return closeHelp();
  rememberOpener();
  openHelp('');
}
