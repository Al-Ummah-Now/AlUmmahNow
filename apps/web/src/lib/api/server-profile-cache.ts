import type { Profile } from '@/interfaces';

/**
 * Short-lived per-isolate server cache for the signed-in user's own profile (#277).
 *
 * Security & isolation invariants:
 * - Keyed by `userId` and bound to a SHA-256 fingerprint of the current `accessToken`.
 *   One user can never receive another user's profile, and a rotated/refreshed session
 *   token never reuses a stale entry.
 * - Only caches `GET /api/profile` (own profile) when `profile.id === userId`.
 * - Never caches `null` (404 / no profile yet) or errors, so a newly created profile
 *   or recovery from an API glitch is visible immediately.
 * - Returns a shallow copy so callers cannot mutate cached state.
 * - Invalidated immediately on any profile edit, create, delete, photo upload, or
 *   public-profile change in the same app; a per-user generation counter ensures an
 *   in-flight read cannot overwrite a newer invalidation.
 */

export const SERVER_PROFILE_TTL_MS = 30_000;
export const SERVER_PROFILE_MAX_ENTRIES = 500;

interface CacheEntry {
  tokenHash: string;
  profile: Profile;
  loadedAt: number;
}

const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<Profile | null>>();
const generations = new Map<string, number>();

async function tokenFingerprint(accessToken: string): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const bytes = new TextEncoder().encode(accessToken);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length; i++) {
      hex += arr[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return accessToken;
}

function generationOf(userId: string): number {
  return generations.get(userId) ?? 0;
}

function bumpGeneration(userId: string): void {
  generations.set(userId, generationOf(userId) + 1);
  if (generations.size > SERVER_PROFILE_MAX_ENTRIES * 2) {
    // Keep generation table bounded; evict oldest entries that have no cached or active state
    for (const key of generations.keys()) {
      if (!entries.has(key)) generations.delete(key);
      if (generations.size <= SERVER_PROFILE_MAX_ENTRIES) break;
    }
  }
}

function storeEntry(userId: string, entry: CacheEntry): void {
  if (entries.has(userId)) entries.delete(userId);
  entries.set(userId, entry);
  while (entries.size > SERVER_PROFILE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * Reads the signed-in user's own profile from the per-isolate short-TTL cache,
 * falling back to `load()` on miss/expiry/token-change.
 */
export async function readServerProfile(
  userId: string,
  accessToken: string,
  load: () => Promise<Profile | null>,
  now: () => number = Date.now,
): Promise<Profile | null> {
  if (!userId || !accessToken) {
    return load();
  }

  // Capture generation synchronously before any await so an invalidation occurring
  // while the token is hashed or while `load()` is in flight wins over this read.
  const startGen = generationOf(userId);
  const tokenHash = await tokenFingerprint(accessToken);
  const existing = entries.get(userId);
  if (
    existing &&
    existing.tokenHash === tokenHash &&
    existing.profile.id === userId &&
    now() - existing.loadedAt < SERVER_PROFILE_TTL_MS
  ) {
    return { ...existing.profile };
  }

  const flightKey = `${userId}\0${tokenHash}`;
  const pending = inFlight.get(flightKey);
  if (pending) {
    const shared = await pending;
    return shared ? { ...shared } : null;
  }

  const promise = load()
    .then((profile) => {
      if (
        profile &&
        profile.id === userId &&
        generationOf(userId) === startGen
      ) {
        storeEntry(userId, { tokenHash, profile: { ...profile }, loadedAt: now() });
      }
      return profile;
    })
    .finally(() => {
      if (inFlight.get(flightKey) === promise) {
        inFlight.delete(flightKey);
      }
    });

  if (generationOf(userId) === startGen) {
    inFlight.set(flightKey, promise);
  }
  const result = await promise;
  return result ? { ...result } : null;
}

/**
 * Invalidates one user's cached own profile (e.g. after edit, create, delete, or photo upload).
 * Any read already in flight for that user will not populate the cache when it finishes.
 */
export function invalidateServerProfile(userId?: string): void {
  if (!userId) return;
  bumpGeneration(userId);
  entries.delete(userId);
  const prefix = `${userId}\0`;
  for (const key of inFlight.keys()) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
}

/** Test helper: clears all cached entries, in-flight reads, and generations. */
export function clearServerProfileCache(): void {
  entries.clear();
  inFlight.clear();
  generations.clear();
}
