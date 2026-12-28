/**
 * First-run hint about the player's touch gestures (#87 item 10): once per device, on touch devices only,
 * and gone after a few seconds.
 *
 * The big Play button and captions come first, and the "Current chapter" note uses the same corner. So the
 * hint comes up only where it covers neither and no note is showing, leaves at once when a caption reaches
 * it, and counts as seen when it could be read. It gives way in the same manner to the progress bar's label
 * (time and chapter) while a mouse is on the bar, which on a small frame reaches up to it. Beside Play it has room on a wide player; on a phone held
 * upright it usually waits until the video starts. A small player with captions on may have no room at all:
 * then it waits for the next video.
 */

import { getTranslations } from './i18n/utils/getTranslations';
import type { SupportedLanguage } from './i18n/types';

export const GESTURE_HINT_KEY = 'playerGestureHintSeen';
export const GESTURE_HINT_MS = 6000;
/** Up this long, it was read */
export const GESTURE_HINT_READ_MS = 3000;
/** Tries on one video: it never comes and goes with every caption */
const TRIES = 2;
const LOOK_EVERY_MS = 250;
/** Room kept between the hint and the nearest caption, Play or bar label */
const CLEARANCE = 4;

/** Also what the "Current chapter" note stays away for (chapter-note.ts) */
export const GESTURE_HINT_SELECTOR = '.vjs-gesture-hint';
/** What it never covers: captions, and Play until the video starts */
const KEEP_CLEAR = '.vjs-big-play-button, .vjs-text-track-display .vjs-text-track-cue > div';
/**
 * The controls as drawn, shown or not: it stays above them, with larger text too. Not the bar's own box or the
 * progress bar's 44px touch area, which reach over empty picture: a tap goes through the hint.
 */
const CONTROLS = '.vjs-progress-holder, .vjs-play-control';
/** Room above the controls: the progress bar's handle stands 3px over it, more while it is dragged */
const CONTROLS_CLEARANCE = 8;
/** The hint's normal size: larger text comes down to it when the frame has no room */
const NORMAL_TEXT_PX = 14;
/** The progress bar's label (ProgressTooltip): there only while the pointer is on the bar, drawn outside the player */
const BAR_LABEL = '.vjs-fanous-tip';
const CHAPTER_NOTE = '.vjs-fanous-chapter-toast';

function alreadySeen(): boolean {
  try {
    return localStorage.getItem(GESTURE_HINT_KEY) !== null;
  } catch {
    // Without storage the hint would return on every video, so stay quiet
    return true;
  }
}

function markSeen(): void {
  try {
    localStorage.setItem(GESTURE_HINT_KEY, '1');
  } catch {
    // Storage blocked
  }
}

function touches(hint: HTMLElement, others: Element[], clearance = CLEARANCE): boolean {
  const h = hint.getBoundingClientRect();
  return others.some((el) => {
    const c = el.getBoundingClientRect();
    return c.width > 0 && c.left < h.right + clearance && c.right > h.left - clearance && c.top < h.bottom + clearance && c.bottom > h.top - clearance;
  });
}

/** Text as large as the reader set it, or as large as fits above the controls. False: no room at all */
function fitAboveControls(player: HTMLElement, hint: HTMLElement): boolean {
  const controls = [...player.querySelectorAll(CONTROLS)];
  if (!touches(hint, controls, CONTROLS_CLEARANCE)) return true;
  hint.style.fontSize = '';
  let size = parseFloat(getComputedStyle(hint).fontSize) || 0;
  while (touches(hint, controls, CONTROLS_CLEARANCE)) {
    size -= 1;
    if (size < NORMAL_TEXT_PX) return false;
    hint.style.fontSize = `${size}px`;
  }
  return true;
}

function coversSomething(player: HTMLElement, hint: HTMLElement): boolean {
  return !fitAboveControls(player, hint) || touches(hint, [...player.querySelectorAll(KEEP_CLEAR), ...document.querySelectorAll(BAR_LABEL)]);
}

function noteShowing(player: HTMLElement): boolean {
  const note = player.parentElement?.querySelector(CHAPTER_NOTE);
  return !!note && getComputedStyle(note).opacity !== '0';
}

/** Shows the hint when there is room for it, unless this device has seen it. Returns the way to stop. */
export function showGestureHintOnce(player: HTMLElement, lang: SupportedLanguage): () => void {
  if (alreadySeen()) return () => undefined;

  const { hint: words, dismiss } = getTranslations(lang).gestures;
  const hint = document.createElement('div');
  hint.className = GESTURE_HINT_SELECTOR.slice(1);
  hint.setAttribute('role', 'status');
  hint.dir = lang === 'ar' ? 'rtl' : 'ltr';

  const text = document.createElement('span');
  text.textContent = words;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'vjs-gesture-hint-close';
  close.setAttribute('aria-label', dismiss);
  close.textContent = '×';
  hint.append(text, close);

  let tries = 0;
  let upSince = 0;
  let frame = 0;

  const takeDown = () => {
    cancelAnimationFrame(frame);
    hint.remove();
  };
  const stop = () => {
    clearInterval(timer);
    takeDown();
  };
  const done = () => {
    markSeen();
    stop();
  };
  // Before every paint: a caption moves with the time, its size, the controls and the frame
  const watch = () => {
    if (!coversSomething(player, hint)) {
      frame = requestAnimationFrame(watch);
      return;
    }
    if (Date.now() - upSince >= GESTURE_HINT_READ_MS) done();
    else if (tries >= TRIES) stop();
    else takeDown();
  };
  const look = () => {
    if (hint.parentNode) {
      if (Date.now() - upSince >= GESTURE_HINT_MS) done();
      return;
    }
    if (noteShowing(player)) return;
    hint.style.fontSize = '';
    player.appendChild(hint);
    if (coversSomething(player, hint)) {
      hint.remove();
      return;
    }
    tries += 1;
    upSince = Date.now();
    frame = requestAnimationFrame(watch);
  };

  close.addEventListener('click', done);
  look();
  const timer = setInterval(look, LOOK_EVERY_MS);
  return stop;
}
