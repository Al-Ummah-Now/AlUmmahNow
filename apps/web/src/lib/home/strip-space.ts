/**
 * The space of the prayer strip at the top of Home (components/islamic/PrayerStrip.tsx). Whether there is one is
 * known only on this device and only after its times are read, and it stands above everything: it pushed the whole
 * page down under the finger. Its height is remembered here, and STRIP_SPACE_SCRIPT gives it its place before the
 * first paint. Only the first time it shows does it still come in.
 */
import { browserStorage } from './sign-in-banner';

export const STRIP_SPACE_KEY = 'aun:home-strip-height';
/** On <html>: the slot's min-height (theme/islamic.css) */
export const STRIP_SPACE_VAR = '--aun-home-strip';
/** More than two lines of the largest text is not a strip's height */
const MAX_PX = 240;

/** Its height as drawn. null: this device shows none, so the next visit keeps no place; the page that is open does, or it would move */
export function rememberStripSpace(height: number | null): void {
  const px = height === null ? 0 : Math.round(height);
  const space = px > 0 && px <= MAX_PX ? px : null;
  if (space !== null) document.documentElement.style.setProperty(STRIP_SPACE_VAR, `${space}px`);
  try {
    if (space === null) browserStorage()?.removeItem(STRIP_SPACE_KEY);
    else browserStorage()?.setItem(STRIP_SPACE_KEY, String(space));
  } catch {
    // Storage is blocked: the strip comes in on each visit
  }
}

/** The script's work again: React may have drawn <html> anew, and a move inside the app runs no script */
export function restoreStripSpace(): void {
  try {
    const px = Number(browserStorage()?.getItem(STRIP_SPACE_KEY));
    if (px > 0 && px <= MAX_PX) document.documentElement.style.setProperty(STRIP_SPACE_VAR, `${px}px`);
  } catch {
    // Storage is blocked: the strip comes in on each visit
  }
}

/** Home was left: its place is as remembered when it is opened again */
export function leaveStripSpace(): void {
  try {
    if (!browserStorage()?.getItem(STRIP_SPACE_KEY)) document.documentElement.style.removeProperty(STRIP_SPACE_VAR);
  } catch {
    document.documentElement.style.removeProperty(STRIP_SPACE_VAR);
  }
}

/** Inline, before the page's content is parsed */
export const STRIP_SPACE_SCRIPT =
  `(function(){try{var v=localStorage.getItem(${JSON.stringify(STRIP_SPACE_KEY)});` +
  `if(v&&/^\\d{1,3}$/.test(v)&&+v<=${MAX_PX})document.documentElement.style.setProperty(${JSON.stringify(STRIP_SPACE_VAR)},v+"px")}catch(e){}})()`;
