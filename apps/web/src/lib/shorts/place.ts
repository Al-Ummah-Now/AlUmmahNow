// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * The place a Short was opened from, so that Back returns to it (wiki AUN-FEED-RANKING §10.4, SH19): how far the list
 * was scrolled, and the pages of it read so far. It belongs to one history entry, which holds its key: opening the same
 * page anew starts at its top. In memory only: after a reload the page is a new one.
 */
const MAX_PLACES = 10;
const places = new Map<string, unknown>();
let count = 0;

const FIELD = 'aunShortsPlace';

/** Call before leaving the page (when a card is pressed) */
export function keepPlace(name: string, place: unknown): void {
  const key = `${name}:${++count}`;
  places.set(key, place);
  if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
  window.history.replaceState({ ...window.history.state, [FIELD]: key }, '');
}

/** The place kept for this list, when the page shown is the one it was kept on */
export function keptPlace<T>(name: string): T | undefined {
  if (typeof window === 'undefined') return undefined;
  const key: unknown = window.history.state?.[FIELD];
  return typeof key === 'string' && key.startsWith(`${name}:`) ? (places.get(key) as T | undefined) : undefined;
}
