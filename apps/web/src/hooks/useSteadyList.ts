'use client';

/**
 * A list that changes by itself (who is live) without moving what the person is looking at: a tap must land on
 * what is under the finger. What is on the page keeps its place and order; what is new comes after it, or waits
 * in `late` while something that stands under the list is in view; what is gone leaves its place empty. Places are
 * closed and the list's own order is back once that is out of view (see useSteady.ts).
 */
import { useEffect, useReducer, useRef, type RefObject } from 'react';
import { BELOW_MARGIN_PX, onQuiet, scrollByMoved, useBrowserLayoutEffect } from './useSteady';

export interface SteadyPlace<T> {
  id: string;
  /** undefined: it is gone, and its place is kept */
  item: T | undefined;
  /** The height its place keeps */
  space: number | undefined;
}

interface SteadyListOptions {
  /** Whose list it is, or what it is filtered by: another one is drawn at once */
  scope?: unknown;
}

export interface SteadyList<T, E extends HTMLElement = HTMLDivElement> {
  /** On the element whose children are the places, one each */
  grid: RefObject<E | null>;
  /** On what stands under the list and must not move (it may be empty) */
  after: RefObject<HTMLDivElement | null>;
  /** On the element that holds `late`, at the end of the page */
  tail: RefObject<HTMLDivElement | null>;
  places: SteadyPlace<T>[];
  /** New ones that wait for their place in the list */
  late: T[];
}

const inWindow = (r: DOMRect) => r.height > 0 && r.bottom > 0 && r.top < window.innerHeight + BELOW_MARGIN_PX;

/** `items` is undefined until the list is known */
export function useSteadyList<T extends { id: string }, E extends HTMLElement = HTMLDivElement>(items: readonly T[] | undefined, { scope }: SteadyListOptions = {}): SteadyList<T, E> {
  const grid = useRef<E>(null);
  const after = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  /** The order on the page; null: nothing drawn yet */
  const order = useRef<{ ids: string[]; scope: unknown } | null>(null);
  const heights = useRef(new Map<string, number>());
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  const drawn = order.current?.scope === scope ? order.current?.ids : undefined;
  const byId = new Map(items?.map((item) => [item.id, item]));
  // The first of an empty list takes the place of what said it was empty
  const ids = items && (drawn?.length ? drawn : items.slice(0, drawn ? 1 : undefined).map((item) => item.id));
  const placed = new Set(ids);
  const late = items?.filter((item) => !placed.has(item.id)) ?? [];
  const places = ids?.map((id) => ({ id, item: byId.get(id), space: byId.has(id) ? undefined : heights.current.get(id) })) ?? [];
  const lateIds = late.map((item) => item.id).join();
  const gone = places.some((place) => !place.item);
  const natural = items?.map((item) => item.id).join() === ids?.join();

  useBrowserLayoutEffect(() => {
    order.current = ids ? { ids, scope } : null;
    if (anchor.current) {
      const { element, top } = anchor.current;
      anchor.current = null;
      scrollByMoved(element.isConnected ? element.getBoundingClientRect().top - top : 0);
    }
    places.forEach((place, i) => {
      const cell = grid.current?.children[i];
      if (place.item && cell) heights.current.set(place.id, cell.getBoundingClientRect().height);
    });
  });

  /** Draws `next` as the order; what is in view stays where it is */
  const settle = (next: string[]) => {
    const kept = new Set(next);
    const cells = [...(grid.current?.children ?? [])].filter((_, i) => kept.has(ids?.[i] ?? ''));
    const element = [...cells, after.current, tail.current].find((e): e is Element => !!e && inWindow(e.getBoundingClientRect()));
    if (element && window.scrollY > 0) {
      document.documentElement.style.setProperty('overflow-anchor', 'none');
      anchor.current = { element, top: element.getBoundingClientRect().top };
    }
    order.current = { ids: next, scope };
    redraw();
  };

  /** `painted`: the person has seen the new ones where they wait */
  const look = (painted: boolean) => {
    if (!grid.current || !ids || !items) return;
    const known = items.map((item) => item.id);
    const cells = [...grid.current.children].map((e) => e.getBoundingClientRect());
    const tailInView = painted && late.length > 0 && !!tail.current && inWindow(tail.current.getBoundingClientRect());
    // Nobody sees it: all of it as it is now
    if (document.visibilityState === 'hidden' || (!tailInView && !cells.some(inWindow))) {
      if (!natural) settle(known);
      return;
    }
    const oneColumn = cells.every((r) => r.left === cells[0].left);
    const next = ids.filter((id, i) => byId.has(id) || inWindow(cells[i]) || (cells[i].bottom <= 0 && !oneColumn));
    // Room for the new ones: nothing under the list, or it is out of view
    const under = after.current?.getBoundingClientRect();
    const room = !tailInView && (!under || !inWindow(under)) && (oneColumn || cells.at(-1)!.bottom > 0);
    if (room) next.push(...late.map((item) => item.id));
    if (next.join() !== ids.join()) settle(next);
  };
  const latest = useRef(look);
  useBrowserLayoutEffect(() => { latest.current = look; });

  // New ones that have room are drawn before the browser paints
  useBrowserLayoutEffect(() => { if (lateIds) latest.current(false); }, [lateIds]);
  const unsettled = !!items && !natural;
  useEffect(() => (unsettled ? onQuiet(() => latest.current(true)) : undefined), [unsettled, gone, lateIds]);

  return { grid, after, tail, places, late };
}
