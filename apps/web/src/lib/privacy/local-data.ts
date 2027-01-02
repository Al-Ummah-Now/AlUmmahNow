/**
 * On-device personal data inventory, retention and erasure (Story 1.3, AC 1, 2, 5).
 *
 * Every localStorage / IndexedDB key the web app writes is listed here with its
 * purpose, classification and retention. `enforceLocalRetention()` runs on
 * every page load (SecurityBootstrap) and `clearLocalPersonalData()` backs the
 * "clear data on this device" action and account deletion.
 */

import { EncryptedStorage } from '@/lib/storage/EncryptedStorage';
import { ConsentManager } from '@/lib/consent/ConsentManager';
import { NOT_INTERESTED_STORAGE_KEY, writeDeviceList } from '@/lib/not-interested/device';
import { forgetHiddenAds, HIDDEN_ADS_KEY } from '@/lib/ads/hidden';
import { LAST_CATEGORIES_KEY } from '@/lib/api/categories';
import { logger } from '@/lib/logger-client';

export type LocalDataClass = 'preference' | 'personal' | 'tracking' | 'session';

export interface LocalDataEntry {
  key: string;
  /** Matches keys by prefix instead of exact name. */
  prefix?: boolean;
  classification: LocalDataClass;
  purpose: string;
  retention: string;
  encrypted: boolean;
}

export const LOCAL_DATA_INVENTORY: ReadonlyArray<LocalDataEntry> = [
  { key: 'aun.enc.watchProgress', classification: 'personal', purpose: 'Resume playback for signed-out viewers', retention: '90 days, max 50 videos', encrypted: true },
  { key: 'aun.enc.searchHistory', classification: 'personal', purpose: 'Your recent searches (private, never sent to the server)', retention: '90 days, max 20 searches', encrypted: true },
  { key: NOT_INTERESTED_STORAGE_KEY, classification: 'personal', purpose: 'Videos you asked not to be suggested while signed out (also in the aun_ni cookie)', retention: 'Until you sign in or clear it, max 50 videos', encrypted: false },
  { key: HIDDEN_ADS_KEY, classification: 'personal', purpose: 'Ads you hid on this device (never sent to the server)', retention: 'Until you clear it, max 200 ads', encrypted: false },
  { key: 'video_views_tracked', classification: 'personal', purpose: 'Avoid counting the same view twice', retention: '30 minutes', encrypted: false },
  { key: 'aun_acting_as', classification: 'session', purpose: 'Keep your open tabs on the same account and channel', retention: 'Until sign-out', encrypted: false },
  { key: 'aun_auth_active', classification: 'session', purpose: 'Follow an account switch made in another of our apps once', retention: 'Until sign-out', encrypted: false },
  { key: 'al-ummah-active-channel', prefix: true, classification: 'session', purpose: 'Written by earlier releases to remember the active channel', retention: 'Removed at the next visit', encrypted: false },
  { key: 'al-ummah-ab-assignments', classification: 'tracking', purpose: 'Keep A/B experiment variants stable (experiments consent only)', retention: '30 days unused', encrypted: false },
  { key: LAST_CATEGORIES_KEY, classification: 'preference', purpose: 'The video categories as last read, for when they cannot be read', retention: 'Until cleared', encrypted: false },
  { key: 'darkmode', classification: 'preference', purpose: 'Theme preference', retention: 'Until cleared', encrypted: false },
  { key: 'preferred-language', classification: 'preference', purpose: 'Language preference', retention: 'Until cleared', encrypted: false },
  { key: 'playerGestureHintSeen', classification: 'preference', purpose: 'Touch gesture hint already shown', retention: 'Until cleared', encrypted: false },
  { key: 'videoPlayerVolume', classification: 'preference', purpose: 'Player volume', retention: 'Until cleared', encrypted: false },
  { key: 'video-player-playback-rate', classification: 'preference', purpose: 'Player speed', retention: 'Until cleared', encrypted: false },
  { key: 'subtitle-settings', classification: 'preference', purpose: 'Subtitle appearance', retention: 'Until cleared', encrypted: false },
  { key: 'last-subtitle-track', classification: 'preference', purpose: 'Last subtitle language', retention: 'Until cleared', encrypted: false },
];

/** Keys from earlier releases that held personal or tracking data and are no longer written. */
export const LEGACY_KEYS: ReadonlyArray<string> = ['pendingVideoAnalytics'];

const VIEW_DEDUPE_WINDOW_MS = 30 * 60 * 1000;

function store(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Remove expired / unconsented data from this device. Returns the number of entries removed. */
export function enforceLocalRetention(now = Date.now()): number {
  const ls = store();
  let removed = EncryptedStorage.purgeExpired(now);
  if (!ls) return removed;

  for (const key of LEGACY_KEYS) {
    if (ls.getItem(key) !== null) {
      ls.removeItem(key);
      removed++;
    }
  }

  // The active channel lives in the session only (contexts/ActiveChannelContext)
  for (const key of Array.from({ length: ls.length }, (_, i) => ls.key(i))) {
    if (key?.startsWith('al-ummah-active-channel')) {
      ls.removeItem(key);
      removed++;
    }
  }

  if (!ConsentManager.hasConsent('experiments') && ls.getItem('al-ummah-ab-assignments') !== null) {
    ls.removeItem('al-ummah-ab-assignments');
    removed++;
  }

  try {
    const raw = ls.getItem('video_views_tracked');
    if (raw) {
      const views = JSON.parse(raw) as Record<string, number>;
      const fresh = Object.fromEntries(
        Object.entries(views).filter(([, ts]) => typeof ts === 'number' && now - ts < VIEW_DEDUPE_WINDOW_MS),
      );
      const dropped = Object.keys(views).length - Object.keys(fresh).length;
      if (dropped > 0) {
        removed += dropped;
        if (Object.keys(fresh).length === 0) ls.removeItem('video_views_tracked');
        else ls.setItem('video_views_tracked', JSON.stringify(fresh));
      }
    }
  } catch {
    ls.removeItem('video_views_tracked');
    removed++;
  }

  if (removed > 0) logger.debug('[Privacy] Local retention removed expired entries', { removed });
  return removed;
}

/**
 * Erase personal and tracking data stored by this app on this device.
 * Preferences (theme, language, player settings) are kept unless
 * `includePreferences` is set. The consent cookie is left in place so the
 * user's choice is still respected.
 */
export async function clearLocalPersonalData(options: { includePreferences?: boolean } = {}): Promise<void> {
  const ls = store();
  if (ls) {
    const doomed: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (!key) continue;
      const entry = LOCAL_DATA_INVENTORY.find(item => (item.prefix ? key.startsWith(item.key) : item.key === key));
      const isLegacy = LEGACY_KEYS.includes(key) || key === 'watchProgress';
      if (isLegacy || (entry && (entry.classification !== 'preference' || options.includePreferences))) {
        doomed.push(key);
      }
    }
    doomed.forEach(key => ls.removeItem(key));
  }
  // Its cookie too, or the list would come back from it
  if (typeof document !== 'undefined') writeDeviceList([]);
  forgetHiddenAds();
  await EncryptedStorage.clearAll();
  logger.debug('[Privacy] Cleared personal data from this device');
}
