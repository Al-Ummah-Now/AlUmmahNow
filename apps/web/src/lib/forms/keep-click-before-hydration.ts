/**
 * A click made before the page has hydrated is not lost.
 *
 * The server's page shows its buttons at once, but they do nothing until React has attached their
 * onClick. On a slow connection or phone a person opens the menu, picks a chip or answers the cookie
 * notice in that moment, and nothing happens: React never hears of the click.
 *
 * Which buttons (one rule, in the recorder): those that say they open something (aria-expanded or
 * aria-haspopup), and those inside a `data-keep-clicks` area (the header, the phone's bottom bar, chips,
 * the cookie notice). Every other button is left alone, so a button that decides something (approve,
 * remove, send, a switch) never acts late: a press lost there is better than one made afterwards.
 *
 * Two parts:
 * - CLICK_RECORDER_SCRIPT, inline in <head>, notes the last such button clicked that React has not
 *   hydrated yet, and stops that click there (React, hydrating at that very moment, would answer it as
 *   well). Any later click takes its place: only what the person did last still counts, and only once.
 *   A button React has just hydrated is not ready either until the page's first effects have run: one of
 *   them closes the menu, and Next follows a changed address (a tab, a filter) only after another.
 * - scheduleKeepClickBeforeHydration(), mounted once in the root layout, makes the noted click once
 *   the button is hydrated, unless the click is older than MAX_AGE_MS or the button has left the screen:
 *   the person has moved on. A menu that opens on the press itself (Radix) gets the press as well, unless
 *   it is open already: it does nothing on a click. From then on the recorder looks only at the buttons that were still
 *   waiting: buttons added later without React (the player's controls) are never its business.
 * Left alone as well, because the browser or another script answers them: links, buttons that submit
 * a form, popover buttons and photo pickers (web's picker-before-hydration.ts).
 *
 * One file, the same in every React app: apps/web and apps/admin-web src/lib/forms/ (admin-web's
 * test/keep-typed-twin.test.ts checks they match). The behaviour is tested in apps/web
 * (src/lib/forms/__tests__) and, in a browser, by both apps' EARLY-TAP tests.
 */

/** Where the recorder keeps the button and the time of the click */
export const CLICKED_PROP = '__aunClickedBeforeHydration';
/** The buttons still waiting for React; not set until the page's first effects have run */
export const WAITING_PROP = '__aunButtonsBeforeHydration';

/** Inline in <head>, before any button is shown. */
export const CLICK_RECORDER_SCRIPT = `document.addEventListener('click',function(e){window.${CLICKED_PROP}=undefined;var b=e.target&&e.target.closest&&e.target.closest('button'),w=window.${WAITING_PROP};if(!b||b.disabled||(b.type!=='button'&&b.form)||b.hasAttribute('popovertarget')||e.target.closest('[data-file-picker]')||(w&&!w.has(b))||!(b.hasAttribute('aria-expanded')||b.hasAttribute('aria-haspopup')||b.closest('[data-keep-clicks]')))return;for(var k in b){if(w&&k.indexOf('__reactProps$')===0)return}window.${CLICKED_PROP}={button:b,at:Date.now()};e.stopImmediatePropagation()},true);`;

/** A click older than this is dropped */
export const MAX_AGE_MS = 5_000;
/** How long the parts that hydrate after the page's first effects are waited for */
const WAIT_MS = 10_000;
const CHECK_MS = 100;

const page = () => window as unknown as { [CLICKED_PROP]?: { button: HTMLElement; at: number }; [WAITING_PROP]?: Set<Element> };
const hydrated = (el: Element) => Object.keys(el).some((k) => k.startsWith('__reactProps$'));

function onScreen(el: Element): boolean {
  const { width, height, top, bottom, left, right } = el.getBoundingClientRect();
  return width > 0 && height > 0 && bottom > 0 && right > 0 && top < window.innerHeight && left < window.innerWidth;
}

/** The person's press again: a menu button may answer the pointer going down, the click, or either */
function press(button: HTMLElement): void {
  if (button.getAttribute('aria-haspopup') === 'menu' && button.getAttribute('aria-expanded') === 'false') {
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, isPrimary: true };
    button.dispatchEvent(new PointerEvent('pointerdown', init));
    button.dispatchEvent(new PointerEvent('pointerup', init));
  }
  button.click();
}

/** Makes the noted click once its button is hydrated. Call it from an effect; returns the clean-up. */
export function scheduleKeepClickBeforeHydration(): () => void {
  let first = true;
  let seen: HTMLElement | undefined;
  page()[WAITING_PROP] ??= new Set([...document.querySelectorAll('button')].filter((b) => !hydrated(b)));
  const run = () => {
    const click = page()[CLICKED_PROP];
    if (!click) return;
    const { button, at } = click;
    if (Date.now() - at > MAX_AGE_MS) {
      page()[CLICKED_PROP] = undefined;
      return;
    }
    if (button.isConnected && !hydrated(button)) return;
    // A part that hydrates later has React's props a moment before React listens: one more round
    if (!first && button.isConnected && seen !== button) {
      seen = button;
      return;
    }
    page()[CLICKED_PROP] = undefined;
    if (button.isConnected && onScreen(button)) press(button);
  };
  // After every effect of this first render: one of them closes the menu when the page changes
  const start = window.setTimeout(() => {
    run();
    first = false;
  }, 0);
  const again = window.setInterval(run, CHECK_MS);
  const stop = window.setTimeout(() => {
    window.clearInterval(again);
    page()[WAITING_PROP] = new Set();
  }, WAIT_MS);
  return () => {
    window.clearTimeout(start);
    window.clearTimeout(stop);
    window.clearInterval(again);
    page()[WAITING_PROP] = new Set();
  };
}
