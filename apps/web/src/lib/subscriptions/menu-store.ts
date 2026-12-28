'use client';

/**
 * The member's subscribed channels, in the server's order (live, new, then the newest video): the side menu
 * shows the first MENU_CHANNELS, the row on the Subscriptions page all of them, page by page. The menu is on
 * every page, so the list is read only when one of the two is shown, and then kept for this tab: opening the
 * menu again within MENU_TTL_MS, on this page or the next, reads nothing. Subscribing, unsubscribing, blocking
 * and visiting a channel keep the kept list right, and read it again at once while it is shown.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { SubscriptionsService, type SubscriptionMenu } from '@/services/api/subscriptions';

export const MENU_CHANNELS = 8;
export const MENU_TTL_MS = 5 * 60 * 1000;
/** The row shows who is live and what is new: read again when it is older than this */
export const ROW_TTL_MS = 60 * 1000;
export const MENU_PAGE_SIZE = 30;
/** A row that was scrolled is read again as far as it was loaded, up to this many pages in one request */
const MAX_PAGES_AT_ONCE = 3;
/** A visit is on its way to the server this long: an answer read meanwhile does not bring the dot back */
const CLEARED_MS = 30 * 1000;
const KEY = 'aun:subscription-menu';

/** `pages`: how many pages of MENU_PAGE_SIZE are in `data` */
type LoadedMenu = SubscriptionMenu & { pages: number };

interface Kept {
  userId: string;
  at: number;
  menu: LoadedMenu;
}

export interface MenuState {
  userId: string | null;
  menu: LoadedMenu | null;
  failed: boolean;
  /** The page after those shown */
  more: 'idle' | 'loading' | 'failed';
}

const EMPTY: MenuState = { userId: null, menu: null, failed: false, more: 'idle' };
let state: MenuState = EMPTY;
let keptAt = 0;
let inflight: { userId: string; request: Promise<void> } | null = null;
/** Moves on every change made here, so an answer read before it is not kept as fresh. */
let changes = 0;
/** Where the list is on screen now: a change reads it again */
let shown = 0;
const cleared = new Map<string, number>();
const listeners = new Set<() => void>();

const getState = (): MenuState => state;

function publish(next: MenuState): void {
  state = next;
  for (const listener of listeners) listener();
}

function keep(userId: string, menu: LoadedMenu, at: number, more: MenuState['more'] = 'idle'): void {
  keptAt = at;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ userId, at, menu } satisfies Kept));
  } catch {
    // Storage is full or off: this page still has it
  }
  publish({ userId, menu, failed: false, more });
}

function restore(userId: string): void {
  if (state.userId === userId) return;
  keptAt = 0;
  cleared.clear();
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Kept | null;
    // One kept by an older version has no `pages`: read it again
    if (kept?.userId === userId && Array.isArray(kept.menu?.data) && kept.menu.pages) {
      keptAt = kept.at;
      publish({ userId, menu: kept.menu, failed: false, more: 'idle' });
      return;
    }
  } catch {
    // Unreadable: read it again
  }
  publish({ userId, menu: null, failed: false, more: 'idle' });
}

/** The answer without the dots of channels opened a moment ago. */
function withoutCleared(menu: SubscriptionMenu): SubscriptionMenu {
  const now = Date.now();
  return { ...menu, data: menu.data.map((c) => (c.hasNew && now - (cleared.get(c.id) ?? 0) < CLEARED_MS ? { ...c, hasNew: false } : c)) };
}

/** Reads the list unless an answer for this account newer than `maxAge` is kept. The list shown stays until then. */
export function loadSubscriptionMenu(userId: string, now = Date.now(), maxAge = MENU_TTL_MS): Promise<void> {
  restore(userId);
  if (state.menu && now - keptAt < maxAge) return Promise.resolve();
  if (inflight?.userId === userId) return inflight.request;
  const before = changes;
  if (state.failed) publish({ ...state, failed: false });
  const pages = Math.min(MAX_PAGES_AT_ONCE, state.menu?.pages ?? 1);
  const request = SubscriptionsService.menu(1, pages * MENU_PAGE_SIZE).then(async (menu) => {
    if (inflight?.request === request) inflight = null;
    // The account was switched while this was read
    if (state.userId !== userId) return;
    // Read before a change made here: shown, it would bring back a channel that was just unsubscribed from
    if (before !== changes && shown > 0) {
      await loadSubscriptionMenu(userId, Date.now(), 0);
      return;
    }
    if (menu) keep(userId, { ...withoutCleared(menu), pages }, before === changes ? now : 0);
    else publish({ ...state, failed: !state.menu });
  });
  inflight = { userId, request };
  return request;
}

/** Adds the next page. A channel already shown (the order moved since) is not shown twice. */
export async function loadMoreSubscriptions(userId: string): Promise<void> {
  const { menu } = state;
  if (state.userId !== userId || !menu?.hasMore || state.more === 'loading') return;
  publish({ ...state, more: 'loading' });
  const next = await SubscriptionsService.menu(menu.pages + 1, MENU_PAGE_SIZE);
  const current = getState();
  if (current.userId !== userId) return;
  // The list was read again, or changed, meanwhile: this page belongs to the old one
  if (current.menu !== menu) {
    if (current.more === 'loading') publish({ ...current, more: 'idle' });
    return;
  }
  if (!next) {
    publish({ ...state, more: 'failed' });
    return;
  }
  const ids = new Set(menu.data.map((c) => c.id));
  const data = [...menu.data, ...withoutCleared(next).data.filter((c) => !ids.has(c.id))];
  keep(userId, { data, total: next.total, hasMore: next.hasMore, pages: menu.pages + 1 }, keptAt);
}

/**
 * After subscribing, unsubscribing or blocking: read again now when the list is on screen, else the next time
 * it is. `removedId`: the channel unsubscribed from, taken out without waiting for the answer.
 */
export function subscriptionsChanged(removedId?: string): void {
  changes += 1;
  keptAt = 0;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept
  }
  const { userId, menu } = state;
  if (removedId && menu) {
    publish({ ...state, more: 'idle', menu: { ...menu, data: menu.data.filter((c) => c.id !== removedId), total: Math.max(0, menu.total - 1) } });
  }
  if (userId && shown > 0) void loadSubscriptionMenu(userId, Date.now(), 0);
}

/** Whether the list shows this channel with new videos. */
export function hasMenuDot(userId: string, channelId: string): boolean {
  restore(userId);
  return state.menu?.data.some((c) => c.id === channelId && c.hasNew) ?? false;
}

/** Clears the "new videos" dot of one channel, or of all, without reading the list again. */
export function clearMenuDots(userId: string, channelId?: string): void {
  restore(userId);
  const now = Date.now();
  for (const id of channelId ? [channelId] : (state.menu?.data ?? []).map((c) => c.id)) cleared.set(id, now);
  if (!state.menu) return;
  const data = state.menu.data.map((c) => (!channelId || c.id === channelId ? { ...c, hasNew: false } : c));
  keep(userId, { ...state.menu, data }, keptAt, state.more === 'loading' ? 'idle' : state.more);
}

/** Tests: forget everything. */
export function resetSubscriptionMenu(): void {
  publish(EMPTY);
  subscriptionsChanged();
  inflight = null;
  cleared.clear();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The list for `userId`, read while `open` when it is older than `maxAge`. */
export function useSubscriptionMenu(userId: string | null, open: boolean, maxAge = MENU_TTL_MS): MenuState {
  const current = useSyncExternalStore(subscribe, getState, () => EMPTY);
  useEffect(() => {
    if (!open || !userId) return;
    shown += 1;
    void loadSubscriptionMenu(userId, Date.now(), maxAge);
    return () => {
      shown -= 1;
    };
  }, [open, userId, maxAge]);
  return current.userId === userId ? current : EMPTY;
}

export interface SubscriptionRow extends MenuState {
  refresh: () => void;
  loadMore: () => void;
}

/** The row of the Subscriptions page: also read again when the member comes back to the tab after a while. */
export function useSubscriptionRow(userId: string | null): SubscriptionRow {
  const current = useSubscriptionMenu(userId, true, ROW_TTL_MS);
  useEffect(() => {
    if (!userId) return;
    const back = () => {
      if (document.visibilityState === 'visible') void loadSubscriptionMenu(userId, Date.now(), ROW_TTL_MS);
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [userId]);
  const refresh = useCallback(() => {
    if (userId) void loadSubscriptionMenu(userId, Date.now(), 0);
  }, [userId]);
  const loadMore = useCallback(() => {
    if (userId) void loadMoreSubscriptions(userId);
  }, [userId]);
  return { ...current, refresh, loadMore };
}
