import type { Profile } from '@/interfaces';

/**
 * Short-lived per-isolate server cache for the signed-in user's own profile (#277).
 *
 * Security & runtime invariants:
 * - Stores ONLY plain cloned data in `entries` — never a fetch-backed Promise (sharing a
 *   Promise across requests on Cloudflare Workers / workerd throws "Cannot perform I/O on
 *   behalf of a different request"; see #2308 / lib/auth/token-refresh.ts). Within a single
 *   request, React's `cache()` in `profiles.ts` already deduplicates callers.
 * - Keyed by `userId` and bound to a SHA-256 fingerprint of the current `accessToken`.
 *   One user can never receive another user's profile, and a rotated/refreshed session
 *   token never reuses a stale entry.
 * - Only caches `GET /api/profile` (own profile) when `profile.id === userId`.
 * - Never caches `null` (404 / no profile yet) or errors, so a newly created profile
 *   or recovery from an API glitch is visible immediately.
 * - Uses `structuredClone` on write and read so callers cannot mutate cached state
 *   (including nested localized fields).
 * - Invalidated immediately on any profile edit, create, delete, photo upload, reload, or
 *   public-profile change in the same app; a per-user generation counter (never evicted
 *   while reads for that user are active) ensures an in-flight read cannot repopulate
 *   stale data after an invalidation.
 */

export const SERVER_PROFILE_TTL_MS = 30_000;
export const SERVER_PROFILE_MAX_ENTRIES = 500;

interface CacheEntry {
  tokenHash: string;
  profile: Profile;
  loadedAt: number;
}

const entries = new Map<string, CacheEntry>();
const generations = new Map<string, number>();
const activeReads = new Map<string, number>();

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
  const next = generationOf(userId) + 1;
  // Refresh recency so recently invalidated users stay at the back of the map
  generations.delete(userId);
  generations.set(userId, next);
  if (generations.size > SERVER_PROFILE_MAX_ENTRIES * 2) {
    // Keep generation table bounded; never evict keys with a cached entry or active read
    for (const key of generations.keys()) {
      if (key === userId || entries.has(key) || (activeReads.get(key) ?? 0) > 0) continue;
      generations.delete(key);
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

  // Capture generation and mark read active synchronously before any await so an
  // invalidation occurring during hashing or `load()` is never evicted and wins.
  const startGen = generationOf(userId);
  activeReads.set(userId, (activeReads.get(userId) ?? 0) + 1);
  try {
    const tokenHash = await tokenFingerprint(accessToken);
    const existing = entries.get(userId);
    if (
      existing &&
      existing.tokenHash === tokenHash &&
      existing.profile.id === userId &&
      now() - existing.loadedAt < SERVER_PROFILE_TTL_MS
    ) {
      return structuredClone(existing.profile);
    }

    const profile = await load();
    if (
      profile &&
      profile.id === userId &&
      generationOf(userId) === startGen
    ) {
      storeEntry(userId, { tokenHash, profile: structuredClone(profile), loadedAt: now() });
    }
    return profile ? structuredClone(profile) : null;
  } finally {
    const remaining = (activeReads.get(userId) ?? 1) - 1;
    if (remaining <= 0) activeReads.delete(userId);
    else activeReads.set(userId, remaining);
  }
}

/**
 * Invalidates one user's cached own profile (e.g. after edit, create, delete, reload, or photo upload).
 * Any read already in flight for that user will not populate the cache when it finishes.
 */
export function invalidateServerProfile(userId?: string): void {
  if (!userId) return;
  bumpGeneration(userId);
  entries.delete(userId);
}

/** Test helper: clears all cached entries, active read counts, and generations. */
export function clearServerProfileCache(): void {
  entries.clear();
  generations.clear();
  activeReads.clear();
}
