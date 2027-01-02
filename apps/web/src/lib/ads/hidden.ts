// tenant-safe file: its state is used in the browser only, where a page is one brand's
/** "Hide this ad" (wiki AUN-ADS §3): the ads hidden on this device, newest first. Never sent anywhere. */
import { AD_CREATIVE_ID } from '@al-ummah/shared-types';
import { browserStorage } from '@/lib/home/sign-in-banner';

export const HIDDEN_ADS_KEY = 'aun:hidden-ads:v1';
export const HIDDEN_ADS_MAX = 200;

/** Also holds when storage is blocked */
let here: string[] = [];

export function readHiddenAds(): string[] {
  try {
    const stored: unknown = JSON.parse(browserStorage()?.getItem(HIDDEN_ADS_KEY) ?? '[]');
    if (Array.isArray(stored)) return [...new Set([...here, ...stored.filter((id): id is string => typeof id === 'string' && AD_CREATIVE_ID.test(id))])];
  } catch {
    // Blocked or not ours: what this page knows
  }
  return here;
}

export function hideAd(id: string): void {
  here = [id, ...readHiddenAds().filter((other) => other !== id)].slice(0, HIDDEN_ADS_MAX);
  try {
    browserStorage()?.setItem(HIDDEN_ADS_KEY, JSON.stringify(here));
  } catch {
    // Full or blocked: hidden until the page is loaded again
  }
}

/** Tests, and "clear data on this device" */
export function forgetHiddenAds(): void {
  here = [];
  try {
    browserStorage()?.removeItem(HIDDEN_ADS_KEY);
  } catch {
    // Blocked: nothing was kept
  }
}
