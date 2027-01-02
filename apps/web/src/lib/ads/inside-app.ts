// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * Whether the website is open inside one of our own apps (docs/features/ads.md): no ads there, or that app would contain
 * ads its store answers don't name. An app adds `?inapp=1` to every page of ours it opens in itself; the tab remembers
 * it, as the next page no longer has it. An Android app that forgot is known by the referrer Android sends.
 */
import { pageBrand } from '@/lib/brand';

export const INSIDE_APP_PARAM = 'inapp';
const KEY = 'aun:inside-app';

let inside = false;

/** Android names the app that opened a page: `android-app://<package>/`. A test build's package has a suffix. */
function fromOurAndroidApp(referrer: string): boolean {
  const from = /^android-app:\/\/([^/]+)/.exec(referrer)?.[1];
  return !!from && Object.values(pageBrand().apps.android ?? {}).some((name) => !!name && (from === name || from.startsWith(`${name}.`)));
}

/** Runs before the page starts, on every load (instrumentation-client.ts). */
export function noteInsideApp(): void {
  inside = new URLSearchParams(window.location.search).get(INSIDE_APP_PARAM) === '1' || fromOurAndroidApp(document.referrer);
  try {
    if (inside) window.sessionStorage.setItem(KEY, '1');
    else inside = window.sessionStorage.getItem(KEY) === '1';
  } catch {
    // Storage blocked: known for this load only
  }
}

export const isInsideApp = (): boolean => inside;
