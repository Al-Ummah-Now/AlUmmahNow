'use client';

/**
 * The side menu's subscribed channels. The menu is on every page, so the list is read only when it is
 * opened, and then kept for this tab: opening it again within MENU_TTL_MS, on this page or the next,
 * reads nothing. Subscribing, unsubscribing and visiting a channel keep the kept list right.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { SubscriptionsService, type SubscriptionMenu } from '@/services/api/subscriptions';

export const MENU_TTL_MS = 5 * 60 * 1000;
const KEY = 'aun:subscription-menu';

interface Kept {
  userId: string;
  at: number;
  menu: SubscriptionMenu;
}

export interface MenuState {
  userId: string | null;
  menu: SubscriptionMenu | null;
  failed: boolean;
}

const EMPTY: MenuState = { userId: null, menu: null, failed: false };
let state: MenuState = EMPTY;
let keptAt = 0;
let inflight: { userId: string; request: Promise<void> } | null = null;
/** Moves on every change made here, so an answer read before it is not kept as fresh. */
let changes = 0;
const listeners = new Set<() => void>();

function publish(next: MenuState): void {
  state = next;
  for (const listener of listeners) listener();
}

function keep(userId: string, menu: SubscriptionMenu, at: number): void {
  keptAt = at;
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ userId, at, menu } satisfies Kept));
  } catch {
    // Storage is full or off: this page still has it
  }
  publish({ userId, menu, failed: false });
}

function restore(userId: string): void {
  if (state.userId === userId) return;
  keptAt = 0;
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Kept | null;
    if (kept?.userId === userId && Array.isArray(kept.menu?.data)) {
      keptAt = kept.at;
      publish({ userId, menu: kept.menu, failed: false });
      return;
    }
  } catch {
    // Unreadable: read it again
  }
  publish({ userId, menu: null, failed: false });
}

/** Reads the menu unless a recent answer for this account is kept. */
export function loadSubscriptionMenu(userId: string, now = Date.now()): Promise<void> {
  restore(userId);
  if (state.menu && now - keptAt < MENU_TTL_MS) return Promise.resolve();
  if (inflight?.userId === userId) return inflight.request;
  const before = changes;
  const request = SubscriptionsService.menu()
    .then((menu) => {
      // The account was switched while this was read
      if (state.userId !== userId) return;
      if (menu) keep(userId, menu, before === changes ? now : 0);
      else publish({ ...state, failed: !state.menu });
    })
    .finally(() => {
      if (inflight?.request === request) inflight = null;
    });
  inflight = { userId, request };
  return request;
}

/** After subscribing or unsubscribing: the next time the menu opens it is read again. */
export function subscriptionsChanged(): void {
  changes += 1;
  keptAt = 0;
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept
  }
}

/** Clears the "new videos" dot of one channel, or of all, without reading the list again. */
export function clearMenuDots(userId: string, channelId?: string): void {
  changes += 1;
  restore(userId);
  if (!state.menu) return;
  const data = state.menu.data.map((c) => (!channelId || c.id === channelId ? { ...c, hasNew: false } : c));
  keep(userId, { ...state.menu, data }, keptAt);
}

/** Tests: forget everything. */
export function resetSubscriptionMenu(): void {
  subscriptionsChanged();
  inflight = null;
  publish(EMPTY);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** The channels for `userId`, read while `open`. */
export function useSubscriptionMenu(userId: string | null, open: boolean): MenuState {
  const current = useSyncExternalStore(subscribe, () => state, () => EMPTY);
  useEffect(() => {
    if (open && userId) void loadSubscriptionMenu(userId);
  }, [open, userId]);
  return current.userId === userId ? current : EMPTY;
}
