/**
 * The address a list is on its way to. A list the server draws keeps the old address until the server has answered; a
 * second choice made by then must start from the first one, not from the address that is still there. So whatever moves
 * the page notes where it is going (AppLink, useListMove), and forgets it once the page is there (ReturnTrail) or the move
 * ended without a new address: sent back to the same page, failed, or to where the page already was.
 */
import { hrefWithParams } from './page-size';

/** Where in a list the page is: a changed filter starts again at the beginning */
const POSITION = ['page', 'cursor', 'offset'];

export interface Move { readonly from: string; readonly to: string }
// tenant-safe: one browser tab's own navigation; nothing is noted on the server
let pending: Move | null = null;

const split = (href: string): [string, URLSearchParams] => {
  const [path = '', query = ''] = href.split('#')[0]!.split('?');
  return [path, new URLSearchParams(query)];
};
const here = () => `${window.location.pathname}${window.location.search}`;

export function noteMove(to: string): Move | null {
  pending = typeof window === 'undefined' ? null : { from: here(), to };
  return pending;
}
/** `move` is over, wherever the page is now. A later one stays. */
export function endMove(move: Move | null): void {
  if (pending === move) pending = null;
}
export function forgetMove(): void {
  pending = null;
}

/** The parameters whose values differ, those left empty counting as left out */
function changed(a: URLSearchParams, b: URLSearchParams): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter((key) => (a.get(key) ?? '') !== (b.get(key) ?? ''));
}

/**
 * `href`, the page's address with the parameters `own` changed, on top of a move that is still under way: `own` are
 * as in `href`, everything else as in that move.
 */
export function onTopOfMove(href: string, own: readonly string[]): string {
  if (typeof window === 'undefined' || !pending || pending.from !== here()) return href;
  const [path, wanted] = split(href);
  const [toPath, to] = split(pending.to);
  if (path !== toPath) return href;
  // Another page of a list whose filters are changing would be a page of the old list
  const onlyMoved = changed(split(pending.from)[1], to).every((key) => POSITION.includes(key));
  const changes: Record<string, string | undefined> = {};
  for (const key of to.keys()) if (!to.get(key)) changes[key] = undefined;
  for (const key of own) if (!POSITION.includes(key)) changes[key] = wanted.get(key) ?? undefined;
  for (const key of POSITION) changes[key] = onlyMoved ? wanted.get(key) ?? undefined : undefined;
  return hrefWithParams(path, to, changes);
}

/** The parameters a row of tabs decides: those that differ from tab to tab, and the order, which each tab has its own of */
export function tabParams(hrefs: readonly string[]): string[] {
  const queries = hrefs.map((href) => split(href)[1]);
  return [...new Set(['sort', ...queries.flatMap((query) => changed(queries[0]!, query))])];
}

/** An address's filters, for comparing: without the empty ones and the place in the list */
export function filtersOf(href: string): string {
  const query = split(href)[1];
  return JSON.stringify([...query].filter(([key, value]) => value && !POSITION.includes(key)).sort());
}
