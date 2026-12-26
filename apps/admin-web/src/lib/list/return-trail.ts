/**
 * Where a back link leads: the list as the admin left it (its tab, filters, sort and page), not its first page.
 *
 * Lists keep their state in the URL, so it is enough to remember the admin addresses this browser tab showed
 * (components/shell/ReturnTrail.tsx writes them) and take the last one of the wanted list. Every link into a page
 * then works, also the ones on other pages and the ones added later: nothing has to pass the list along.
 *
 * A page opened in a new tab has no trail yet: the page it was opened from is its referrer. Opened directly, the
 * list opens as usual.
 *
 * Only an address of the list the caller names is ever returned, rebuilt from its path and query, so a stored or
 * referring address cannot lead anywhere else.
 */
import { logger } from '@/lib/logger-client';

export const RETURN_TRAIL_KEY = 'aun-admin-trail';
const TRAIL_MAX = 50;
const ORIGIN = 'https://admin.invalid';

export interface ReturnRule {
  /** Query keys that make the same path another page (`/newsletter?issue=…` is an issue, not the list) */
  without?: readonly string[];
  /** What a query key of `list` means when the address leaves it out */
  defaults?: Readonly<Record<string, string>>;
}

/** The trail with `address` as the last one shown (newest first). */
export function withAddress(trail: readonly string[], address: string): string[] {
  return [address, ...trail.filter((a) => a !== address)].slice(0, TRAIL_MAX);
}

/** The newest of `addresses` that shows `list` (same path, and the query `list` itself has), or `list`. */
export function returnAddress(list: string, addresses: readonly string[], { without = [], defaults = {} }: ReturnRule = {}): string {
  const wanted = new URL(list, ORIGIN);
  for (const address of addresses) {
    if (!/^\/(?![/\\])/.test(address)) continue;
    const seen = URL.canParse(address, ORIGIN) ? new URL(address, ORIGIN) : null;
    if (!seen || seen.origin !== ORIGIN || seen.pathname !== wanted.pathname) continue;
    if (without.some((key) => seen.searchParams.has(key))) continue;
    if ([...wanted.searchParams].every(([key, value]) => (seen.searchParams.get(key) ?? defaults[key]) === value)) return `${seen.pathname}${seen.search}`;
  }
  return list;
}

/** The newest of `addresses` that is a page outside `area` (`/help` and all below it), or null. */
export function lastOutside(area: string, addresses: readonly string[]): string | null {
  for (const address of addresses) {
    if (!/^\/(?![/\\])/.test(address) || !URL.canParse(address, ORIGIN)) continue;
    const seen = new URL(address, ORIGIN);
    if (seen.origin !== ORIGIN || seen.pathname.startsWith('//') || seen.pathname === area || seen.pathname.startsWith(`${area}/`)) continue;
    return `${seen.pathname}${seen.search}`;
  }
  return null;
}

/** The trail when the browser refuses its storage: this page's life long. */
// tenant-safe: set in the browser only, where there is one person on one site
let kept: string[] = [];

function readTrail(): string[] {
  try {
    const stored: unknown = JSON.parse(window.sessionStorage.getItem(RETURN_TRAIL_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((a): a is string => typeof a === 'string') : [];
  } catch (error) {
    logger.debug('[return-trail] Not read', { error: error instanceof Error ? error.message : String(error) });
    return kept;
  }
}

/** The admin page is now at `address` (path and query). */
export function rememberAddress(address: string): void {
  kept = withAddress(readTrail(), address);
  try {
    window.sessionStorage.setItem(RETURN_TRAIL_KEY, JSON.stringify(kept));
  } catch (error) {
    logger.debug('[return-trail] Not kept', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** The page this one was opened from, as an address of this site. */
function referrer(): string[] {
  const from = URL.canParse(document.referrer) ? new URL(document.referrer) : null;
  return from && from.origin === window.location.origin ? [`${from.pathname}${from.search}`] : [];
}

/** In the browser: the page shown before those of `area`, or null when there was none. */
export function pageBefore(area: string): string | null {
  return lastOutside(area, [...readTrail(), ...referrer()]);
}

/** In the browser: the address `list` goes back to. A component that renders it uses `useReturnTo`. */
export function returnTo(list: string, rule?: ReturnRule): string {
  return returnAddress(list, [...readTrail(), ...referrer()], rule);
}
