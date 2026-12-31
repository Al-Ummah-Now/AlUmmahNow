/**
 * The Shorts player's Back (wiki AUN-FEED-RANKING §10.4, SH19): to the page before, or Home when there is none. The length
 * of the history does not tell: it counts the pages ahead too (a Short in a new tab, its channel, then the browser's Back).
 */
interface EntryList {
  canGoBack: boolean;
  entries: () => unknown[];
}

/** How long a page before has to show itself where the browser cannot tell whether there is one */
export const BACK_WAIT_MS = 1500;

export function leavePlayer(back: () => void, home: () => void): void {
  const { history, location } = window;
  const known = (window as unknown as { navigation?: EntryList }).navigation;
  // `known` lists this site's pages only: more in the history than there means another site's page
  if (known?.canGoBack || (known && history.length > known.entries().length)) return back();
  if (known || history.length <= 1) return home();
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
