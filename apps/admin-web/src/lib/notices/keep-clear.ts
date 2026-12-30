/**
 * A notice in the screen's corner never covers the page's Save or main action.
 *
 * Every floating notice (live notifications, Undo, "saved", a new version) has its place in CSS. While
 * one is on screen this moves it away from its edge, just past whatever it would cover there:
 * - always: the Save bar (`data-save-bar`), other bars marked `data-keep-clear`, submit buttons, the phone's
 *   tab bar, the header, the player's controls, the floating player, and notices that were there before it;
 * - where there is room: any other main button (`.b-primary`).
 * With too little room between those it gets `data-low` (its CSS may show less then) and, if that is not enough,
 * becomes lower and scrolls inside.
 *
 * Use it as the notice's ref: `<div ref={keepClear} …>`. `--notice-from: top` on the element says its place
 * is at the top edge. Moving is by the CSS `translate` property, so animations with `transform` still work.
 *
 * One file, the same in apps/web and apps/admin-web src/lib/notices/ (admin-web's test/keep-typed-twin.test.ts
 * checks they match). Tested in apps/web.
 */

export interface Box { top: number; bottom: number; left: number; right: number }
export interface Place { shift: number; height: number }

const ALWAYS = '[data-save-bar],[data-keep-clear],button[type="submit"],nav.tabbar,.ah,.shell-header,.vjs-control-bar,.custom-video-player[data-mini]';
const WITH_ROOM = '.b-primary';
const GAP = 8;
/** Lower than this a notice cannot be read */
const MIN_HEIGHT = 72;

/** How far a notice moves so that it covers none of `others`; null when there is no such place on the screen */
export function shiftFor(own: Box, others: readonly Box[], from: 'top' | 'bottom', screen: number): number | null {
  let { top, bottom } = own;
  for (let i = 0; i <= others.length; i++) {
    const hit = others.find((o) => o.left < own.right && o.right > own.left && o.top < bottom + GAP && o.bottom > top - GAP);
    if (!hit) return top >= 0 && bottom <= screen ? top - own.top : null;
    const by = from === 'bottom' ? hit.top - GAP - bottom : hit.bottom + GAP - top;
    top += by;
    bottom += by;
  }
  return null;
}

/** Where a notice goes: at its full height past everything, then past what must stay free, then lower */
export function placeFor(own: Box, always: readonly Box[], withRoom: readonly Box[], from: 'top' | 'bottom', screen: number): Place {
  const full = own.bottom - own.top;
  const all = shiftFor(own, [...always, ...withRoom], from, screen);
  if (all !== null) return { shift: all, height: full };
  for (let height = full; height >= Math.min(MIN_HEIGHT, full); height -= 8) {
    const shift = shiftFor(from === 'bottom' ? { ...own, top: own.bottom - height } : { ...own, bottom: own.top + height }, always, from, screen);
    if (shift !== null) return { shift, height };
  }
  return { shift: 0, height: full };
}

/** The notices on screen, oldest first: a later one goes past the earlier ones */
// tenant-safe: elements of the page open in this browser tab
const notices: HTMLElement[] = [];
// tenant-safe: as above
const updates = new Set<() => void>();

function boxesOf(selector: string, own: HTMLElement): Box[] {
  return [...document.querySelectorAll<HTMLElement>(selector)]
    .filter((el) => !notices.some((n) => n.contains(el)) && !own.contains(el) && getComputedStyle(el).visibility !== 'hidden')
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.height > 0);
}

/** Keeps the notice clear while it is on screen. A React ref: returns the clean-up. */
export function keepClear(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined;
  let shift = 0;
  let frame = 0;
  let settled = 0;
  const cap = (height: number | null) => {
    el.style.maxHeight = height === null ? '' : `${height}px`;
    el.style.overflowY = height === null ? '' : 'auto';
  };
  const place = () => {
    frame = 0;
    const scrolled = el.scrollTop;
    // Measured as it would be with all the room it wants
    if (el.style.maxHeight) cap(null);
    el.removeAttribute('data-low');
    const from = getComputedStyle(el).getPropertyValue('--notice-from').trim() === 'top' ? 'top' : 'bottom';
    const before = notices.slice(0, notices.indexOf(el)).map((n) => n.getBoundingClientRect()).filter((b) => b.height > 0);
    const always = [...boxesOf(ALWAYS, el), ...before];
    const withRoom = boxesOf(WITH_ROOM, el);
    const fit = () => {
      const { left, right, top, bottom, height } = el.getBoundingClientRect();
      return { height, place: placeFor({ left, right, top: top - shift, bottom: bottom - shift }, always, withRoom, from, window.innerHeight) };
    };
    let { height, place: next } = fit();
    if (!height) return;
    if (next.height < height) {
      // Its own CSS may show less of it now ([data-low]); what is still too high scrolls
      el.setAttribute('data-low', '');
      ({ height, place: next } = fit());
      if (next.height < height) {
        cap(next.height);
        el.scrollTop = scrolled;
      }
    }
    if (next.shift !== shift) el.style.translate = next.shift ? `0 ${next.shift}px` : '';
    shift = next.shift;
  };
  const later = () => {
    frame ||= window.requestAnimationFrame(place);
    // Once more when it is quiet: WebKit tells a sticky bar's new place only after the scroll event
    window.clearTimeout(settled);
    settled = window.setTimeout(place, 150);
  };

  notices.push(el);
  updates.add(later);
  place();
  // The page scrolls, a Save bar appears, a line wraps, the floating player opens
  const events = ['scroll', 'resize', 'transitionend', 'animationend'] as const;
  events.forEach((type) => window.addEventListener(type, later, { capture: true, passive: true }));
  const nodes = new window.MutationObserver(later);
  nodes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'data-mini'] });
  const sizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => updates.forEach((update) => update()));
  sizes?.observe(el);
  sizes?.observe(document.body);
  return () => {
    window.cancelAnimationFrame(frame);
    window.clearTimeout(settled);
    events.forEach((type) => window.removeEventListener(type, later, { capture: true }));
    nodes.disconnect();
    sizes?.disconnect();
    el.style.translate = '';
    notices.splice(notices.indexOf(el), 1);
    updates.delete(later);
    updates.forEach((update) => update());
  };
}
