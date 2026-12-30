/**
 * The places of what Home learns only on this device and only after its first paint: the prayer strip at the top and
 * the row of Ramadan (components/islamic). Each came in above the rest and pushed the page down under the finger. Its
 * height is remembered here, and KEPT_SPACE_SCRIPT gives it its place before the first paint. Only the first time it
 * shows does it still come in.
 */
import { browserStorage } from './sign-in-banner';

export type KeptPlace = 'strip' | 'ramadan';

/** `maxPx`: more is not its height. The variable is on <html>: the slot's min-height (theme/islamic.css) */
export const KEPT_PLACES: Record<KeptPlace, { key: string; variable: string; maxPx: number }> = {
  // Two lines of the largest text
  strip: { key: 'aun:home-strip-height', variable: '--aun-home-strip', maxPx: 240 },
  // With the season's videos
  ramadan: { key: 'aun:home-ramadan-height', variable: '--aun-home-ramadan', maxPx: 720 },
};

const style = () => document.documentElement.style;

/** Its height as drawn. null: this device shows none, so the next visit keeps no place; the page that is open does, or it would move */
export function rememberSpace(place: KeptPlace, height: number | null): void {
  const { key, variable, maxPx } = KEPT_PLACES[place];
  const px = height === null ? 0 : Math.round(height);
  const space = px > 0 && px <= maxPx ? px : null;
  if (space !== null) style().setProperty(variable, `${space}px`);
  try {
    if (space === null) browserStorage()?.removeItem(key);
    else browserStorage()?.setItem(key, String(space));
  } catch {
    // Storage is blocked: it comes in on each visit
  }
}

/** The script's work again: React may have drawn <html> anew, and a move inside the app runs no script */
export function restoreSpace(place: KeptPlace): void {
  const { key, variable, maxPx } = KEPT_PLACES[place];
  try {
    const px = Number(browserStorage()?.getItem(key));
    if (px > 0 && px <= maxPx) style().setProperty(variable, `${px}px`);
  } catch {
    // Storage is blocked: it comes in on each visit
  }
}

/** Home was left: the place is as remembered when it is opened again */
export function leaveSpace(place: KeptPlace): void {
  const { key, variable } = KEPT_PLACES[place];
  try {
    if (!browserStorage()?.getItem(key)) style().removeProperty(variable);
  } catch {
    style().removeProperty(variable);
  }
}

/** Inline, before the page's content is parsed */
export const KEPT_SPACE_SCRIPT =
  `(function(){try{${JSON.stringify(Object.values(KEPT_PLACES).map(({ key, variable, maxPx }) => [key, variable, maxPx]))}.forEach(function(p){` +
  `var v=localStorage.getItem(p[0]);if(v&&/^\\d{1,3}$/.test(v)&&+v<=p[2])document.documentElement.style.setProperty(p[1],v+"px")})}catch(e){}})()`;
