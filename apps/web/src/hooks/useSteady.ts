'use client';

/**
 * A part of a page that comes or goes by itself (who is live) without moving what the person is looking
 * at: a tap must land on what is under the finger. What comes waits while its place is in view; what goes is
 * gone at once (it may have been made private), but leaves its space. Once the place is out of view the row is
 * drawn or the space closed, and above the view the page is scrolled by as much as it grew or shrank.
 * Done here because Safari before 27 has no scroll anchoring.
 *
 * A page too short to scroll never moves the place out of view: what waits to come can be drawn at the end
 * of the page meanwhile (`waits`, `tail`), where it pushes nothing.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, type RefObject } from 'react';

/** No scroll and no finger for this long before the page is scrolled: it would stop a flick on an iPhone */
export const STEADY_QUIET_MS = 150;
/** Counts as in view under the bottom edge: a phone browser's bars come and go over it */
export const BELOW_MARGIN_PX = 120;

export const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Calls `run` after the page was scrolled or touched, once it is quiet, and at once when the page is hidden */
export function onQuiet(run: () => void): () => void {
  let touching = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!touching) run(); }, STEADY_QUIET_MS);
  };
  const touch = (event: TouchEvent) => {
    touching = event.touches.length > 0;
    wait();
  };
  const hidden = () => {
    if (document.visibilityState === 'hidden') run();
  };
  wait();
  const passive = { passive: true } as const;
  window.addEventListener('scroll', wait, passive);
  window.addEventListener('resize', wait, passive);
  window.addEventListener('touchstart', touch, passive);
  window.addEventListener('touchend', touch, passive);
  window.addEventListener('touchcancel', touch, passive);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    clearTimeout(timer);
    window.removeEventListener('scroll', wait);
    window.removeEventListener('resize', wait);
    window.removeEventListener('touchstart', touch);
    window.removeEventListener('touchend', touch);
    window.removeEventListener('touchcancel', touch);
    document.removeEventListener('visibilitychange', hidden);
  };
}

/** Scrolls by what a change above the view added or took, before the browser paints */
export function scrollByMoved(moved: number): void {
  if (moved !== 0) window.scrollBy({ top: moved, behavior: 'instant' });
  // Two frames: the browser's own anchoring must not correct the same change again
  requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.style.removeProperty('overflow-anchor')));
}

type Place = 'above' | 'view' | 'below';

/** Where the page goes on after the slot */
function endOf(slot: Element): number {
  for (let next = slot.nextElementSibling; next; next = next.nextElementSibling) {
    if (next.getClientRects().length > 0) return next.getBoundingClientRect().top;
  }
  return slot.parentElement?.getBoundingClientRect().bottom ?? 0;
}

function placeOf(slot: Element): Place {
  const end = endOf(slot);
  if (end <= 0) return 'above';
  const start = slot.getClientRects().length > 0 ? slot.getBoundingClientRect().top : end;
  return start >= window.innerHeight + BELOW_MARGIN_PX ? 'below' : 'view';
}

interface SteadyOptions {
  /** Does the value draw anything? Only this changing moves the page; a new value of the same kind is drawn at once */
  present: boolean;
  /** Nothing under it is on the page yet: draw every change at once, and the one that comes with the rest of the page */
  free?: boolean;
  /** Whose value it is (the viewer, the search): another one is drawn at once */
  scope?: string | null;
}

export interface Steady<T> {
  /** On an element at the place itself that is always there (hidden while empty) */
  slot: RefObject<HTMLDivElement | null>;
  /** What to draw there */
  shown: T;
  /** The height the slot keeps (min-height) after what was in it went; undefined: its own */
  space: number | undefined;
  /** `value` waits to come */
  waits: boolean;
  /** On what stands at the end of the page meanwhile: while that is in view the change waits on */
  tail: RefObject<HTMLDivElement | null>;
}

export function useSteady<T>(value: T, { present, free = false, scope = null }: SteadyOptions): Steady<T> {
  const slot = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const drawn = useRef({ value, present, scope, free });
  const endBefore = useRef<number | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  const height = useRef(0);
  const release = useRef(false);
  const waits = present !== drawn.current.present && scope === drawn.current.scope && !free && !drawn.current.free && !release.current;
  const comes = waits && present;
  const shown = comes ? drawn.current.value : value;

  useBrowserLayoutEffect(() => {
    release.current = false;
    if (!waits) drawn.current = { value, present, scope, free };
    if (endBefore.current === null || !slot.current) return;
    const moved = endOf(slot.current) - endBefore.current;
    endBefore.current = null;
    scrollByMoved(moved);
  });

  // How tall it is while there is something in it
  const filled = present && !waits;
  useEffect(() => {
    const element = slot.current;
    if (!filled || !element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { height.current = element.getBoundingClientRect().height; });
    observer.observe(element);
    return () => observer.disconnect();
  }, [filled]);

  useBrowserLayoutEffect(() => {
    if (!waits) return;
    const draw = (place: Place) => {
      if (place === 'above' && slot.current) {
        document.documentElement.style.setProperty('overflow-anchor', 'none');
        endBefore.current = endOf(slot.current);
      }
      release.current = true;
      redraw();
    };
    const whenQuiet = () => {
      if (!slot.current) return;
      const place = placeOf(slot.current);
      const tailInView = !!tail.current && tail.current.getBoundingClientRect().top < window.innerHeight;
      if (document.visibilityState === 'hidden' || (place !== 'view' && !tailInView)) draw(place);
    };

    const place = slot.current ? placeOf(slot.current) : 'below';
    // Nobody is looking, or it is further down, or the page is not scrolled at all: nothing to wait for
    if (document.visibilityState === 'hidden' || place === 'below' || (place === 'above' && window.scrollY <= 0)) {
      draw(place);
      return;
    }
    return onQuiet(whenQuiet);
  }, [waits]);

  return { slot, shown, space: waits && !present ? height.current : undefined, waits: comes, tail };
}
