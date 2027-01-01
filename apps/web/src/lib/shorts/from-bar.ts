// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * Whether the Shorts player was opened with the Shorts button of the bar or the menu: only then has it no Back
 * (wiki AUN-FEED-RANKING §10.4, SH19). Kept in memory, not in the URL: a shared or reloaded link has Back.
 */
let fromBar = false;
const listeners = new Set<() => void>();

export function setOpenedFromBar(on: boolean): void {
  if (fromBar === on) return;
  fromBar = on;
  listeners.forEach((listener) => listener());
}
export const openedFromBar = (): boolean => fromBar;
export function subscribeOpenedFromBar(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
