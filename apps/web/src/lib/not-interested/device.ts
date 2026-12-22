/**
 * A signed-out device's "Not interested" list (Epic 29.11, #372), newest first. localStorage holds it; the
 * `aun_ni` cookie mirrors it so the web's server can send it to api-videos (X-Not-Interested) and pages render
 * without those videos. Browsers may drop a cookie set by a script after a week: the list then writes it again.
 * At sign-in the list is merged into the account and cleared here.
 */
import { MAX_GUEST_NOT_INTERESTED, decodeNotInterested, encodeNotInterested } from '@al-ummah/shared-types';
import { browserStorage } from '@/lib/home/sign-in-banner';
import { blocksCookie } from '@/lib/viewer-blocks/cookie';

export const NOT_INTERESTED_COOKIE = 'aun_ni';
export const NOT_INTERESTED_STORAGE_KEY = 'aun:not-interested:v1';

function cookieValue(): string | undefined {
  try {
    return document.cookie.split('; ').find((c) => c.startsWith(`${NOT_INTERESTED_COOKIE}=`))?.slice(NOT_INTERESTED_COOKIE.length + 1);
  } catch {
    return undefined;
  }
}

/** The device's list; the cookie's when storage has none (cleared or blocked). */
export function readDeviceList(): string[] {
  try {
    const stored = decodeNotInterested(browserStorage()?.getItem(NOT_INTERESTED_STORAGE_KEY));
    if (stored.length) return stored;
  } catch {
    // Storage blocked: the cookie may still hold it
  }
  return decodeNotInterested(cookieValue());
}

/** Keeps the newest MAX_GUEST_NOT_INTERESTED in storage and the cookie; an empty list removes both. */
export function writeDeviceList(ids: readonly string[]): void {
  const value = encodeNotInterested(ids.slice(0, MAX_GUEST_NOT_INTERESTED));
  try {
    document.cookie = blocksCookie(NOT_INTERESTED_COOKIE, value);
  } catch {
    // Cookies blocked: the list still holds in this browser
  }
  try {
    if (value) browserStorage()?.setItem(NOT_INTERESTED_STORAGE_KEY, value);
    else browserStorage()?.removeItem(NOT_INTERESTED_STORAGE_KEY);
  } catch {
    // Storage full or blocked: the cookie still holds it
  }
}
