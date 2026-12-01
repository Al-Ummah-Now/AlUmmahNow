'use client';

import { safeSameOriginPath } from '@/lib/security/safe-input';

/**
 * Back from the editor to the exact list it was opened from (same status,
 * filters, sort and scroll): the list records its URL when a row is opened,
 * and the editor's Back goes back in history when that is where it came from,
 * instead of a fresh navigation that starts the list over.
 */
const KEY = 'studio:list-return';

interface ListNavigation {
  currentEntry?: { key: string } | null;
  traverseTo(key: string): { finished: Promise<unknown> };
}

export function listNavigation() {
  return (window as Window & { navigation?: ListNavigation }).navigation;
}

/** Called when a row opens `target` (an editor or analytics path) from the list. */
export function rememberListUrl(channelId: string, target: string): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({
      channelId,
      target: target.split('?')[0],
      url: `${window.location.pathname}${window.location.search}`,
      navigationKey: listNavigation()?.currentEntry?.key,
    }));
  } catch {
    // Storage unavailable: Back falls back to a link to the list
  }
}

export interface ListReturn {
  /** The list URL, with its status, filters and sort */
  url: string;
  /** True when the page now open is the one the list opened: history.back() returns to it */
  cameFromList: boolean;
  navigationKey?: string;
}

/** Where this channel's editor goes back to, if it was opened from the list. */
export function listReturn(channelId: string, pathname: string): ListReturn | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    const entry = raw ? (JSON.parse(raw) as { channelId?: string; url?: string; target?: string; navigationKey?: string }) : null;
    const safeUrl = entry?.channelId === channelId ? safeSameOriginPath(entry.url) : null;
    if (!safeUrl) return null;
    return {
      url: safeUrl,
      cameFromList: entry?.target === pathname,
      ...(typeof entry?.navigationKey === 'string' ? { navigationKey: entry.navigationKey } : {}),
    };
  } catch {
    return null;
  }
}

export function forgetListUrl(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // nothing to forget
  }
}
