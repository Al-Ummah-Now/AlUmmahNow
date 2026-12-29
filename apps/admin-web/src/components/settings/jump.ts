/**
 * The jump to one setting (or a whole section) of an admin page: find it, open whatever hides it, scroll it clear of
 * the sticky header, put the keyboard on its control and highlight it for a moment. Plain DOM, no React, so the shell
 * and the tests drive the same code.
 *
 * A page marks its settings with:
 * - `data-setting="<section>.<name>"` on the field with its label;
 * - `data-setting-reveals="<setting> <setting>"` on a switch that shows those settings only when it is on;
 * - `data-setting-opens="<section>"` on the button that opens the dialog holding that section's settings.
 */
import { sectionOfAnchor } from './anchor';

export const SETTING_HIGHLIGHT_ATTR = 'data-setting-highlight';
export const SETTING_HIGHLIGHT_CLASS = 'setting-anchor-highlight';
export const SETTING_HIGHLIGHT_MS = 2800;
/** How long a page may take to show a setting before its section is all there is */
const WAIT_MS = 20_000;
/** While the page is still loading around it, the setting is kept in view for this long */
const SETTLE_MS = 1500;
/** Room kept between the sticky header and the setting */
const GAP = 16;

/** On a highlighted setting without padding of its own: the highlight keeps clear of its text (globals.css) */
const BARE_ATTR = 'data-setting-bare';

const CONTROLS = 'input:not([type="hidden"]):not([type="file"]), select, textarea, [role="switch"], [role="combobox"]';
const USER_INPUT = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

// tenant-safe: browser only, one open page shows one tenant's admin
let highlighted: { el: HTMLElement; timer: ReturnType<typeof setTimeout> } | null = null;
// tenant-safe: browser only, one open page shows one tenant's admin
let stopJump: (() => void) | null = null;

function clearHighlight() {
  if (!highlighted) return;
  clearTimeout(highlighted.timer);
  highlighted.el.removeAttribute(SETTING_HIGHLIGHT_ATTR);
  highlighted.el.removeAttribute(BARE_ATTR);
  highlighted.el.classList.remove(SETTING_HIGHLIGHT_CLASS);
  highlighted = null;
}

function highlight(el: HTMLElement) {
  clearHighlight();
  // Force reflow so choosing the same setting again restarts the transition
  void el.offsetWidth;
  el.toggleAttribute(BARE_ATTR, parseFloat(getComputedStyle(el).paddingInlineStart) < 4);
  el.setAttribute(SETTING_HIGHLIGHT_ATTR, 'true');
  el.classList.add(SETTING_HIGHLIGHT_CLASS);
  highlighted = { el, timer: setTimeout(clearHighlight, SETTING_HIGHLIGHT_MS) };
}

/** The bottom of the sticky header, which covers whatever is scrolled under it. */
function headerBottom(): number {
  const header = document.querySelector('.shell-header');
  return header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
}

function scrollTo(el: HTMLElement) {
  const top = headerBottom() + GAP;
  const before = el.style.scrollMarginTop;
  el.style.scrollMarginTop = `${top}px`;
  // Centred when it fits; a tall section starts under the header, so its title and first fields are what is seen.
  // At once, not smooth: a smooth scroll stops short when the page is still loading above it
  const fits = el.getBoundingClientRect().height <= window.innerHeight - top - GAP;
  el.scrollIntoView?.({ behavior: 'instant' as ScrollBehavior, block: fits ? 'center' : 'start' });
  el.style.scrollMarginTop = before;
}

/** The setting's own control: the chosen radio, else the first usable control (one of a setting inside it comes last), else its button or link. */
function controlOf(el: HTMLElement): HTMLElement | null {
  const usable = (n: HTMLElement) => !n.matches(':disabled') && !n.closest('[hidden]');
  const all = (selector: string) => [el, ...el.querySelectorAll<HTMLElement>('*')].filter((n) => n.matches(selector) && usable(n));
  const found = all(CONTROLS);
  const own = found.filter((n) => n.closest('[data-setting]') === el);
  const controls = own.length ? own : found;
  return controls.find((n) => n.matches('input[type="radio"]:checked')) ?? controls[0] ?? all('button, a[href]')[0] ?? null;
}

function focus(el: HTMLElement, onControl: boolean) {
  const control = onControl ? controlOf(el) : null;
  if (!control && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  (control ?? el).focus?.({ preventScroll: true });
}

function land(el: HTMLElement, onControl: boolean) {
  scrollTo(el);
  focus(el, onControl);
  highlight(el);
}

/** Open the closed parts around an element; true when something was opened, so the page needs a moment. */
function open(el: HTMLElement): boolean {
  let opened = false;
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement && !node.open) {
      node.open = true;
      opened = true;
    } else if (node.hidden && node.id) {
      document.querySelector<HTMLElement>(`[aria-controls="${node.id}"][aria-expanded="false"]`)?.click();
      opened = true;
    }
  }
  return opened;
}

type Found = { el: HTMLElement; exact: boolean; onControl: boolean };

/** The setting's element, else the switch that brings it back, else (for a section) the section. */
function find(anchor: string): Found | null {
  const marked = document.querySelectorAll<HTMLElement>(`[data-setting="${anchor}"]`);
  const el = [...marked].find((n) => !n.closest('[hidden]')) ?? marked[0];
  if (el) return { el, exact: true, onControl: true };
  const reveals = document.querySelector<HTMLElement>(`[data-setting-reveals~="${anchor}"]`);
  if (reveals) return { el: reveals, exact: true, onControl: true };
  const byId = document.getElementById(anchor);
  // A row whose id is its setting (Features) has one control, and that is where the keyboard goes
  return byId ? { el: byId, exact: true, onControl: byId.hasAttribute('data-setting-row') } : null;
}

/**
 * Scroll to a section or setting that is on the page now, focus it and highlight it. Returns false when it is not
 * in the document.
 */
export function focusSettingAnchor(anchor: string): boolean {
  if (typeof document === 'undefined' || !anchor) return false;
  const found = find(anchor);
  if (!found) return false;
  open(found.el);
  land(found.el, found.onControl);
  return true;
}

/**
 * Jump to a setting that may not be on the page yet: a tab that is still loading, a dialog that has to open, a closed
 * group. Watches the page instead of guessing a delay; its section is shown meanwhile, and stays when the setting never
 * comes. Stops as soon as the admin scrolls, types or taps. Returns the way to cancel it.
 */
export function jumpToSetting(anchor: string): () => void {
  stopJump?.();
  const section = sectionOfAnchor(anchor);
  let done = false;
  let onSection = false;
  let pressed = false;
  let frame = 0;

  const stop = () => {
    if (done) return;
    done = true;
    observer.disconnect();
    clearTimeout(deadline);
    if (frame) cancelAnimationFrame(frame);
    for (const type of USER_INPUT) window.removeEventListener(type, stop, true);
    if (stopJump === stop) stopJump = null;
  };

  /** Keep it in view and focused while the page around it still moves (data loading above it, a dialog opening). */
  const settle = (found: Found) => {
    observer.disconnect();
    clearTimeout(deadline);
    const until = Date.now() + SETTLE_MS;
    let top = found.el.getBoundingClientRect().top;
    const watch = () => {
      if (done) return;
      // Drawn again by the page: the new element is the setting now
      if (!found.el.isConnected) {
        const next = find(anchor);
        if (next) {
          found = next;
          land(next.el, next.onControl);
          top = next.el.getBoundingClientRect().top;
        }
      } else {
        const now = found.el.getBoundingClientRect().top;
        if (Math.abs(now - top) > 2) {
          scrollTo(found.el);
          top = found.el.getBoundingClientRect().top;
        }
        if (!found.el.contains(document.activeElement)) focus(found.el, found.onControl);
      }
      if (Date.now() < until) frame = requestAnimationFrame(watch);
      else stop();
    };
    frame = requestAnimationFrame(watch);
  };

  const attempt = () => {
    if (done) return;
    const found = find(anchor);
    if (found) {
      if (open(found.el) && found.el.closest('[hidden]')) return;
      land(found.el, found.onControl);
      settle(found);
      return;
    }
    const opener = pressed ? null : document.querySelector<HTMLElement>(`[data-setting-opens="${section}"]`);
    if (opener && section !== anchor) {
      pressed = true;
      opener.click();
      return;
    }
    const around = onSection || section === anchor ? null : document.getElementById(section);
    if (around) {
      onSection = true;
      land(around, false);
    }
  };

  const observer = new MutationObserver(attempt);
  const deadline = setTimeout(stop, WAIT_MS);
  stopJump = stop;
  for (const type of USER_INPUT) window.addEventListener(type, stop, { capture: true, passive: true });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'id', 'data-setting'] });
  attempt();
  return stop;
}

const AGAIN = 'aun:setting-jump';

/** The address already names this setting (chosen twice in a row): nothing navigates, so say it here. */
export function jumpAgain() {
  window.dispatchEvent(new Event(AGAIN));
}

export function onJumpAgain(listener: () => void): () => void {
  window.addEventListener(AGAIN, listener);
  return () => window.removeEventListener(AGAIN, listener);
}
