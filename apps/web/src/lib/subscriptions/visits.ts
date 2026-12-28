'use client';

/**
 * Visits to subscribed channels and to the Subscriptions page: what "new" is measured from. One visit is
 * recorded once: going around the channel's tabs, or reloading, within VISIT_MS sends nothing.
 */
import { SubscriptionsService } from '@/services/api/subscriptions';
import { clearMenuDots, hasMenuDot } from './menu-store';

export const VISIT_MS = 30 * 60 * 1000;
const CHANNELS_KEY = 'aun:subscription-visits';
const FEED_KEY = 'aun:subscription-feed-visit';

function read<T>(key: string): T | null {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is full or off: the visit is recorded again next time
  }
}

/** The member is on a subscribed channel's page: its videos are no longer new. */
export async function visitChannel(userId: string, channelId: string, now = Date.now()): Promise<void> {
  const kept = read<{ userId: string; at: Record<string, number> }>(CHANNELS_KEY);
  const at = Object.fromEntries(Object.entries(kept?.userId === userId ? kept.at : {}).filter(([, time]) => now - time < VISIT_MS));
  // Seen a moment ago, unless a video came out since
  if (at[channelId] && !hasMenuDot(userId, channelId)) return;
  clearMenuDots(userId, channelId);
  // Before the answer: a second render must not send it twice
  write(CHANNELS_KEY, { userId, at: { ...at, [channelId]: now } });
  if (await SubscriptionsService.visit({ target: 'channel', channelId })) return;
  delete at[channelId];
  write(CHANNELS_KEY, { userId, at });
}

/**
 * The Subscriptions page was opened: returns the visit its videos are compared with (ms; null: this is
 * the first one). It stays the same for the whole visit, so a refresh does not make the new ones old.
 */
export function visitFeed(userId: string, lastVisitAt: string | null | undefined, now = Date.now()): number | null {
  const kept = read<{ userId: string; at: number; since: number | null }>(FEED_KEY);
  if (kept?.userId === userId && now - kept.at < VISIT_MS) return kept.since;
  const last = lastVisitAt ? Date.parse(lastVisitAt) : NaN;
  const since = Number.isFinite(last) ? last : null;
  write(FEED_KEY, { userId, at: now, since });
  void SubscriptionsService.visit({ target: 'feed' });
  return since;
}
