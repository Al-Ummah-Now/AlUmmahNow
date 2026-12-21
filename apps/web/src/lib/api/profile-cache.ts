// tenant-safe file: its state is used in the browser only, where a page is one brand's
import type { Profile } from '@/interfaces';

/**
 * One profile read per user in the browser, shared by every component that shows it (#303, #277).
 *
 * The header, its account rows, ProfileGuard and the settings header each asked for the signed-in
 * user's profile on mount through a Server Action. Server Actions run one at a time, so a page load
 * queued ~6 identical reads, each one a worker → API request. Now:
 *
 * - callers asking while a read is in flight share it (one Server Action);
 * - a loaded profile is reused for FRESH_MS, so moving between pages does not read it again;
 * - "no profile" (or a failed read) is never kept: the next caller asks again, so a just-created
 *   profile is seen at once;
 * - the app's own changes (edit, photo, create) put the new profile here; switching account,
 *   removing one and signing out clear everything.
 *
 * Browser only. On the server this module is shared by every request in the isolate, so it must
 * never hold anything there: `readProfileShared` just calls the loader (a server-side reader is
 * deduplicated per request with React's `cache` instead, lib/api/profiles.ts).
 */

/** How long a loaded profile is reused (changes made on another device show after this) */
export const PROFILE_FRESH_MS = 60_000;

interface Entry {
  promise: Promise<Profile | null>;
  /** When the profile arrived; undefined while the read is in flight */
  loadedAt?: number;
  profile?: Profile;
}

type Listener = (userId: string, profile: Profile | null) => void;

const entries = new Map<string, Entry>();
const listeners = new Set<Listener>();

function inBrowser(): boolean {
  return typeof window !== 'undefined';
}

function notify(userId: string, profile: Profile | null): void {
  for (const listener of listeners) {
    try {
      listener(userId, profile);
    } catch {
      // One listener's failure never stops the others
    }
  }
}

/**
 * The user's profile: the one already loaded or loading in this tab, else `load(userId)` once.
 */
export function readProfileShared(
  userId: string,
  load: (userId: string) => Promise<Profile | null>,
  now: () => number = Date.now
): Promise<Profile | null> {
  if (!inBrowser()) return load(userId);

  const existing = entries.get(userId);
  if (existing && (existing.loadedAt === undefined || now() - existing.loadedAt < PROFILE_FRESH_MS)) {
    return existing.promise;
  }

  const entry: Entry = { promise: Promise.resolve(null) };
  entry.promise = load(userId).then(
    (profile) => {
      // Cleared or replaced meanwhile (sign-out, switch, an edit): leave the newer state alone
      if (entries.get(userId) !== entry) return profile;
      if (profile) {
        entry.profile = profile;
        entry.loadedAt = now();
      } else {
        entries.delete(userId);
      }
      return profile;
    },
    (error: unknown) => {
      if (entries.get(userId) === entry) entries.delete(userId);
      throw error;
    }
  );
  entries.set(userId, entry);
  return entry.promise;
}

/** The fresh profile already loaded for this user, if any (no read) */
export function peekProfile(userId: string, now: () => number = Date.now): Profile | undefined {
  const entry = entries.get(userId);
  if (!entry?.profile || entry.loadedAt === undefined || now() - entry.loadedAt >= PROFILE_FRESH_MS) return undefined;
  return entry.profile;
}

/** The app just saved this profile (edit, photo, create): every reader gets it without a read */
export function primeProfile(profile: Profile, now: () => number = Date.now): void {
  if (!inBrowser() || !profile?.id) return;
  entries.set(profile.id, { promise: Promise.resolve(profile), loadedAt: now(), profile });
  notify(profile.id, profile);
}

/** Forget one user's profile, or every profile (sign-out, account switch or removal) */
export function invalidateProfile(userId?: string): void {
  if (userId) {
    entries.delete(userId);
    return;
  }
  entries.clear();
}

/** Told whenever the app saves a profile, so shown names and photos follow at once */
export function subscribeProfile(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
