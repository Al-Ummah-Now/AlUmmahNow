/**
 * The Shorts player's Back (wiki AUN-FEED-RANKING §10.4, SH19): to the page before, or Home when there is none. The length
 * of the history does not tell: it counts the pages ahead too (a Short in a new tab, a link in it, then the browser's Back).
 * A page just opened is the last one, though, so the Short a visit begins at notes then how many are behind it, on its own
 * history entry: that stays with it, also while other sites are visited.
 */
interface EntryList {
  canGoBack: boolean;
  entries: () => unknown[];
}

/** How long a page before has to show itself where nothing tells whether there is one */
export const BACK_WAIT_MS = 1500;

const FIELD = 'aunShortsBehind';
// tenant-safe: the browser's own, a count of pages in this tab, kept from one move to the next page; only effects and presses set it
let carried: number | undefined;

function noted(): number | undefined {
  const value: unknown = window.history.state?.[FIELD];
  return typeof value === 'number' ? value : undefined;
}

/** The visit began at the address that is open: by a link or a typed address, not by Back or a reload */
function beganHere(): boolean {
  const [visit] = performance.getEntriesByType?.('navigation') as PerformanceNavigationTiming[] | undefined ?? [];
  if (visit?.type !== 'navigate') return false;
  return new URL(visit.name).pathname === window.location.pathname;
}

/** Call when a Short is shown */
export function notePagesBehind(): void {
  const behind = noted() ?? carried ?? (beganHere() ? window.history.length - 1 : undefined);
  carried = undefined;
  if (behind !== undefined && noted() === undefined) window.history.replaceState({ ...window.history.state, [FIELD]: behind }, '');
}

/** Call before a move that takes the place of the page: the next Short has the same pages behind it */
export function carryPagesBehind(): void {
  carried = noted();
}

export function leavePlayer(back: () => void, home: () => void): void {
  const { history, location } = window;
  const known = (window as unknown as { navigation?: EntryList }).navigation;
  const behind = noted();
  if (known?.canGoBack || (behind ?? 0) > 0) return back();
  // `known` lists this site's pages only. More in the history than there: another site's page, behind or ahead
  if (behind === 0 || history.length <= (known ? known.entries().length : 1)) return home();
  const here = location.href;
  const stop = () => {
    window.clearTimeout(timer);
    window.removeEventListener('popstate', stop);
    window.removeEventListener('pagehide', stop);
  };
  const timer = window.setTimeout(() => {
    stop();
    if (location.href === here) home();
  }, BACK_WAIT_MS);
  window.addEventListener('popstate', stop);
  window.addEventListener('pagehide', stop);
  back();
}
