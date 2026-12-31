/**
 * Filters kept in the address of a page whose server part does not depend on them (Studio's videos, search, Explore).
 *
 * Written at once, not with router.push or router.replace: those ask the server first. Until it answered nothing
 * showed, a second change started from the old address and brought back the filter just removed, and what the filter
 * moved on the page moved late, under a menu that was already open. Next follows a history call into useSearchParams.
 */

/** The filters as they are now, also when the page has not drawn the last change yet. */
export const addressParams = () => new URLSearchParams(window.location.search);

/** `push`: Back returns to the filters before. */
export function writeAddress(pathname: string, query: string, how: 'push' | 'replace' = 'replace'): void {
  const url = query ? `${pathname}?${query}` : pathname;
  if (url === window.location.pathname + window.location.search) return;
  // null: Next leaves a call alone that carries its own state
  if (how === 'push') window.history.pushState(null, '', url);
  else window.history.replaceState(null, '', url);
}
