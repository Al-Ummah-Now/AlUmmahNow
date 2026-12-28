// tenant-safe file: its state is used in the browser only, where a page is one brand's
import { logger } from '@/lib/logger-client';
/**
 * Watch History Service
 *
 * Handles watch progress tracking for video playback.
 * Features:
 * - Save watch progress to API (authenticated users)
 * - Load saved progress for resume functionality
 * - Encrypted on-device fallback for unauthenticated users (EncryptedStorage)
 * - Sync device progress to API on authentication
 * - Efficient throttling to prevent API spam
 * - Retention: 90 days / 50 videos on the device
 *
 * API Endpoints (api-videos):
 * - POST   /api/watch-history                     record a watch (creates entry)
 * - POST   /api/watch-history/:videoId/progress   update progress of an entry
 * - GET    /api/watch-history/:videoId/progress   get progress for resume
 * - GET    /api/watch-history                     list history (paginated)
 * - DELETE /api/watch-history/:videoId            remove one entry
 * - DELETE /api/watch-history                     clear all history
 */

import { EncryptedStorage } from '@/lib/storage/EncryptedStorage';
import { getApiUrl } from '@/lib/runtime-config';
import type { VideoCollaborator } from '@al-ummah/shared-types';
import { getClientAuthHeaders } from '@/lib/auth/client-token';
import { parseWatchHistoryPage } from '@/lib/watch-history/parse-page';

/** Resolved per call: runtime config is injected after module evaluation. */
const apiBase = (): string => getApiUrl();

/**
 * Watch history entry as returned by GET /api/watch-history
 */
export interface WatchHistoryItem {
  id: string;
  userId: string;
  videoId: string;
  videoTitle: string;
  /** The video's current title per language (the list API reads it from the video); show it before videoTitle */
  videoTitleLocalized?: Record<string, string>;
  videoThumbnail?: string;
  videoDuration: number;
  channelId: string;
  channelName: string;
  /** The channel's name per language (lib/channel-name.ts) */
  channelNameLocalized?: Record<string, string>;
  /** The other channels named on the video (missing when there are none) */
  collaborators?: VideoCollaborator[];
  firstWatchedAt: string;
  lastWatchedAt: string;
  watchCount: number;
  progress: number;
  completed: boolean;
  percentageWatched: number;
}

export interface WatchHistoryPage {
  entries: WatchHistoryItem[];
  total: number;
  hasMore: boolean;
  cursor?: string;
  /** A search (`q`): how many of the newest entries it covered (the API searches at most 200) */
  searched?: number;
}

/**
 * Watch progress data structure
 */
export interface WatchProgress {
  videoId: string;
  userId?: string;
  currentTime: number;
  duration: number;
  completed: boolean; // true if watched >90%
  timestamp: string; // ISO date string
}

/**
 * Storage key for watch progress kept on the device (anonymous users). The
 * encrypted value lives under EncryptedStorage's prefix; the bare key is the
 * legacy plaintext location that is migrated and removed on first access.
 */
const STORAGE_KEY = 'watchProgress';

let warnedMalformedPage = false;

/**
 * A history page whose `entries` is not an array (an older API, a proxy error
 * body, a test mock) is read as an empty page instead of crashing every
 * caller that maps over it. Warned once per page load, not on every call.
 */
export function toWatchHistoryPage(body: unknown): WatchHistoryPage {
  const { page, malformed, entriesType } = parseWatchHistoryPage(body);
  if (malformed && !warnedMalformedPage) {
    warnedMalformedPage = true;
    logger.warn('[WatchHistoryService] History page without an entries array; showing none', { entriesType });
  }
  return page;
}

/** Test hook: lets the once-per-load warning fire again. */
export function resetWatchHistoryPageWarning(): void {
  warnedMalformedPage = false;
}

/** Retention for on-device watch progress (see docs/compliance/GDPR.md). */
export const LOCAL_PROGRESS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** Upper bound on videos remembered on the device. */
export const LOCAL_PROGRESS_MAX_ENTRIES = 50;

/** Keep only the fields resume needs: no user id is stored on the device. */
function minimizeLocalProgress(progress: WatchProgress): WatchProgress {
  return {
    videoId: progress.videoId,
    currentTime: progress.currentTime,
    duration: progress.duration,
    completed: progress.completed,
    timestamp: progress.timestamp,
  };
}

/**
 * Apply the on-device retention policy: drop entries older than
 * LOCAL_PROGRESS_RETENTION_MS and keep the LOCAL_PROGRESS_MAX_ENTRIES newest.
 */
export function applyLocalProgressRetention(
  stored: Record<string, WatchProgress>,
  now = Date.now()
): Record<string, WatchProgress> {
  const cutoff = now - LOCAL_PROGRESS_RETENTION_MS;
  const fresh = Object.values(stored).filter(entry => {
    const time = new Date(entry?.timestamp).getTime();
    return entry && typeof entry.videoId === 'string' && Number.isFinite(time) && time >= cutoff;
  });
  fresh.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  return Object.fromEntries(
    fresh.slice(0, LOCAL_PROGRESS_MAX_ENTRIES).map(entry => [entry.videoId, minimizeLocalProgress(entry)])
  );
}

/**
 * Read the pre-encryption plaintext entry, if any. It stays on the device until
 * its encrypted copy is written (removeLegacyPlaintextProgress), so a read cut
 * short mid-migration never loses it.
 */
function readLegacyPlaintextProgress(): Record<string, WatchProgress> | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, WatchProgress>;
  } catch {
    // unreadable: dropped below
  }
  removeLegacyPlaintextProgress();
  return null;
}

function removeLegacyPlaintextProgress(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage unavailable: nothing to remove
  }
}

/**
 * On-device progress is read, changed and written back asynchronously (the
 * encryption is async), so two operations at once would each start from the
 * same stored value: the later write drops the earlier one's change, and a
 * second read during the legacy migration found neither the plaintext nor the
 * not-yet-written encrypted copy. React Strict Mode runs the player's load
 * effect twice at once, which lost the saved position that way (#1696). Every
 * operation on it therefore runs one after another.
 */
let localProgressQueue: Promise<unknown> = Promise.resolve();

function withLocalProgress<T>(operation: () => Promise<T>): Promise<T> {
  const run = localProgressQueue.then(operation, operation);
  localProgressQueue = run.catch(() => undefined);
  return run;
}

/**
 * Watch History Service for managing video playback progress
 */
export class WatchHistoryService {
  /**
   * Save watch progress to API (authenticated users only)
   *
   * @param progress - Watch progress data
   * @param authToken - JWT authentication token
   * @returns Promise resolving to success status
   */
  static async saveProgress(
    progress: WatchProgress,
    authToken: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const headers = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`,
      };
      const body = JSON.stringify({
        progress: progress.currentTime,
        duration: progress.duration,
      });

      // Update the existing entry; the API says recorded: false on the first save
      let response = await fetch(
        `${apiBase()}/api/watch-history/${encodeURIComponent(progress.videoId)}/progress`,
        { method: 'POST', headers, body }
      );

      const saved = response.ok ? await response.json().catch(() => null) : null;
      // 404 is the previous API's answer, for the window while the two deploy
      if (response.status === 404 || saved?.recorded === false) {
        response = await fetch(`${apiBase()}/api/watch-history`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            videoId: progress.videoId,
            progress: progress.currentTime,
            duration: progress.duration,
          }),
        });
      }

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
        return {
          success: false,
          error: errorData.error || `Failed to save progress: ${response.statusText}`,
        };
      }

      return { success: true };
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to save progress:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Network error',
      };
    }
  }

  /**
   * Get watch progress from API (authenticated users only)
   *
   * @param videoId - Video ID to get progress for
   * @param authToken - JWT authentication token
   * @returns Promise resolving to watch progress or null
   */
  static async getProgress(
    videoId: string,
    authToken: string
  ): Promise<WatchProgress | null> {
    try {
      const response = await fetch(
        `${apiBase()}/api/watch-history/${encodeURIComponent(videoId)}/progress`,
        {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${authToken}`,
          },
        }
      );

      if (!response.ok) {
        if (response.status === 404) {
          return null;
        }
        throw new Error(`Failed to get progress: ${response.statusText}`);
      }

      const data: {
        videoId: string;
        progress: number | null;
        duration: number;
        completed: boolean;
        lastWatchedAt?: string;
      } = await response.json();
      if (data.progress === null) return null;
      return {
        videoId: data.videoId || videoId,
        currentTime: data.progress || 0,
        duration: data.duration || 0,
        completed: !!data.completed,
        timestamp: data.lastWatchedAt || new Date().toISOString(),
      };
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to get progress:', error);
      return null;
    }
  }

  /**
   * Save watch progress on this device (fallback for unauthenticated users).
   *
   * Stored encrypted (EncryptedStorage) because viewing history is personal
   * data. Only what resume needs is kept (no user id), at most
   * LOCAL_PROGRESS_MAX_ENTRIES entries, each for LOCAL_PROGRESS_RETENTION_MS.
   *
   * @param progress - Watch progress data
   */
  static async saveLocal(progress: WatchProgress): Promise<void> {
    try {
      await withLocalProgress(async () => {
        const stored = await this.getStoredProgress();
        stored[progress.videoId] = minimizeLocalProgress(progress);
        await this.writeStoredProgress(stored);
      });
      if (process.env.NODE_ENV === 'development') {
        logger.debug('[WatchHistoryService] Saved progress locally (encrypted)', { videoId: progress.videoId });
      }
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to save progress locally:', error);
    }
  }

  /**
   * Get watch progress saved on this device
   *
   * @param videoId - Video ID to get progress for
   * @returns Watch progress or null if not found
   */
  static async getLocal(videoId: string): Promise<WatchProgress | null> {
    try {
      const stored = await withLocalProgress(() => this.getStoredProgress());
      return stored[videoId] || null;
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to get local progress:', error);
      return null;
    }
  }

  /**
   * Read all locally stored progress, migrating the legacy plaintext
   * `watchProgress` localStorage entry into encrypted storage on first access
   * and applying the retention policy.
   */
  private static async getStoredProgress(): Promise<Record<string, WatchProgress>> {
    const legacy = readLegacyPlaintextProgress();
    const encrypted = (await EncryptedStorage.getItem<Record<string, WatchProgress>>(STORAGE_KEY)) ?? {};
    const merged = legacy ? { ...legacy, ...encrypted } : encrypted;
    const pruned = applyLocalProgressRetention(merged);
    if (legacy || Object.keys(pruned).length !== Object.keys(encrypted).length) {
      await this.writeStoredProgress(pruned);
    }
    if (legacy) removeLegacyPlaintextProgress();
    return pruned;
  }

  private static async writeStoredProgress(stored: Record<string, WatchProgress>): Promise<void> {
    const pruned = applyLocalProgressRetention(stored);
    if (Object.keys(pruned).length === 0) {
      EncryptedStorage.removeItem(STORAGE_KEY);
      return;
    }
    await EncryptedStorage.setItem(STORAGE_KEY, pruned, { ttlMs: LOCAL_PROGRESS_RETENTION_MS });
  }

  /**
   * Sync all locally stored progress to the API after authentication, then
   * remove what was synced from the device.
   *
   * @param authToken - JWT authentication token
   * @returns Promise resolving to sync results
   */
  static async syncLocalToAPI(
    authToken: string
  ): Promise<{ synced: number; failed: number }> {
    try {
      // The API calls run outside the queue so a slow network never holds up resume reads
      const stored = await withLocalProgress(() => this.getStoredProgress());
      const syncedEntries = new Map<string, WatchProgress>();

      let synced = 0;
      let failed = 0;

      for (const [videoId, progress] of Object.entries(stored)) {
        const result = await this.saveProgress({ ...progress }, authToken);
        if (result.success) {
          synced++;
          syncedEntries.set(videoId, progress);
        } else {
          failed++;
        }
      }

      if (synced > 0 && process.env.NODE_ENV === 'development') {
        logger.debug(`[WatchHistoryService] Synced ${synced} items from device storage to API`);
      }

      // Remove what was synced, keeping any entry saved again on this device meanwhile
      await withLocalProgress(async () => {
        const current = await this.getStoredProgress();
        for (const [videoId, progress] of syncedEntries) {
          if (current[videoId]?.timestamp === progress.timestamp) delete current[videoId];
        }
        await this.writeStoredProgress(current);
      });
      return { synced, failed };
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to sync local progress to API:', error);
      return { synced: 0, failed: 0 };
    }
  }

  /**
   * Clear progress for a specific video
   *
   * @param videoId - Video ID to clear progress for
   * @param authToken - Optional JWT token for authenticated users
   */
  static async clearProgress(videoId: string, authToken?: string): Promise<void> {
    try {
      if (authToken) {
        await fetch(
          `${apiBase()}/api/watch-history/${encodeURIComponent(videoId)}`,
          {
            method: 'DELETE',
            headers: {
              'Authorization': `Bearer ${authToken}`,
            },
          }
        );
      }

      await withLocalProgress(async () => {
        const stored = await this.getStoredProgress();
        delete stored[videoId];
        await this.writeStoredProgress(stored);
      });
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to clear progress:', error);
    }
  }

  /** Remove all watch progress stored on this device. */
  static clearLocal(): void {
    const clear = async () => {
      EncryptedStorage.removeItem(STORAGE_KEY);
      removeLegacyPlaintextProgress();
    };
    void clear();
    // A save already under way would write its entries back: clear again once it is done
    void withLocalProgress(clear);
  }
  /**
   * List the active account's watch history (newest first).
   * Uses the browser auth token (cookies are httpOnly).
   */
  static async list(
    params: { limit?: number; cursor?: string; completed?: boolean; q?: string } = {}
  ): Promise<WatchHistoryPage | null> {
    try {
      const headers = await getClientAuthHeaders();
      if (!headers.Authorization) return null;
      const query = new URLSearchParams({ sort: 'newest', limit: String(params.limit ?? 20) });
      if (params.cursor) query.set('cursor', params.cursor);
      if (params.completed !== undefined) query.set('completed', String(params.completed));
      if (params.q && params.q.trim()) query.set('q', params.q.trim());
      const response = await fetch(`${apiBase()}/api/watch-history?${query.toString()}`, {
        headers,
      });
      if (!response.ok) {
        logger.warn('[WatchHistoryService] List failed', { status: response.status });
        return null;
      }
      return toWatchHistoryPage(await response.json());
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to list history:', error);
      return null;
    }
  }

  /**
   * Remove a single video from the active account's watch history.
   */
  static async remove(videoId: string): Promise<boolean> {
    try {
      const headers = await getClientAuthHeaders();
      if (!headers.Authorization) return false;
      // keepalive: a remove made final as the page is left (the undo toast's time cut short) still reaches the API
      const response = await fetch(`${apiBase()}/api/watch-history/${encodeURIComponent(videoId)}`, {
        method: 'DELETE',
        headers,
        keepalive: true,
      });
      if (!response.ok) {
        logger.warn('[WatchHistoryService] Remove failed', { videoId, status: response.status });
      }
      return response.ok;
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to remove history entry:', error);
      return false;
    }
  }

  /**
   * Clear the active account's entire watch history.
   */
  static async clearAll(): Promise<boolean> {
    try {
      const headers = await getClientAuthHeaders();
      if (!headers.Authorization) return false;
      const response = await fetch(`${apiBase()}/api/watch-history`, {
        method: 'DELETE',
        headers,
      });
      if (!response.ok) {
        logger.warn('[WatchHistoryService] Clear failed', { status: response.status });
      }
      return response.ok;
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to clear history:', error);
      return false;
    }
  }

  /**
   * Whether recording is paused for the active account (null on failure).
   */
  static async getPaused(): Promise<boolean | null> {
    try {
      const headers = await getClientAuthHeaders();
      if (!headers.Authorization) return null;
      const response = await fetch(`${apiBase()}/api/watch-history/settings`, {
        headers,
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { paused?: boolean };
      return data.paused === true;
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to load history settings:', error);
      return null;
    }
  }

  /**
   * Pause or resume recording for the active account. Returns the stored
   * value, or null on failure.
   */
  static async setPaused(paused: boolean): Promise<boolean | null> {
    try {
      const authHeaders = await getClientAuthHeaders();
      if (!authHeaders.Authorization) return null;
      const response = await fetch(`${apiBase()}/api/watch-history/settings`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused }),
      });
      if (!response.ok) {
        logger.warn('[WatchHistoryService] Pause toggle failed', { status: response.status });
        return null;
      }
      const data = (await response.json()) as { paused?: boolean };
      return data.paused === true;
    } catch (error) {
      logger.error('[WatchHistoryService] Failed to change history settings:', error);
      return null;
    }
  }

  /**
   * Check if progress should be saved for a video
   *
   * Don't save progress for very short videos (< 30 seconds)
   *
   * @param duration - Video duration in seconds
   * @returns True if progress should be saved
   */
  static shouldSaveProgress(duration: number): boolean {
    const MIN_DURATION = 30; // 30 seconds
    return duration >= MIN_DURATION;
  }

  /**
   * Calculate if video is completed (>90% watched)
   *
   * @param currentTime - Current playback position in seconds
   * @param duration - Total video duration in seconds
   * @returns True if video is considered completed
   */
  static isCompleted(currentTime: number, duration: number): boolean {
    const COMPLETION_THRESHOLD = 0.9; // 90%
    return currentTime / duration >= COMPLETION_THRESHOLD;
  }
}

/** The entry's title in the page language: the video's localized title, else the stored one. */
export function entryTitle(entry: Pick<WatchHistoryItem, 'videoTitle' | 'videoTitleLocalized'>, lang: string): string {
  return entry.videoTitleLocalized?.[lang] || entry.videoTitle;
}
