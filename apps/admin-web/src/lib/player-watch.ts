/**
 * When the admin player gives up on a copy, and what it says when none is left. No DOM, so it is tested on its own.
 *
 * A copy is given up only when nothing at all has arrived for a while: a slow connection that still receives data, or
 * a video that is moving, starts the wait again every time.
 */

/** Without one byte or one step of playback for this long, the next copy is tried. */
export const GIVE_UP_MS = 15_000;
/** Longer where the browser plays the stream itself: it does not say that a slow segment is still arriving. */
export const NATIVE_GIVE_UP_MS = 45_000;
export const WATCH_EVERY_MS = 1_000;

export interface Watched {
  /** The player is waiting for data: before it can start, or stopped in the middle of playing */
  wanting: boolean;
  /** Bytes, buffer and position in one value: any change means something arrived */
  mark: string;
}

/** Tells, called regularly, whether the wait for this copy is over. */
export function watchFor(limit: number = GIVE_UP_MS): (now: number, seen: Watched) => boolean {
  let since: number | null = null;
  let last = '';
  return (now, { wanting, mark }) => {
    if (!wanting || since === null || mark !== last) {
      since = now;
      last = mark;
      return false;
    }
    return now - since >= limit;
  };
}

export type PlayFailure = 'expired' | 'missing' | 'slow' | 'offline' | 'other';

/** What went wrong with a copy, from the answer of its server where there was one. */
export function failureOf(status: number | null, timedOut: boolean, online: boolean): PlayFailure {
  if (!online) return 'offline';
  if (status === 401 || status === 403 || status === 410) return 'expired';
  if (status === 404) return 'missing';
  return timedOut ? 'slow' : 'other';
}

/** One message for all the copies that failed: what the person can do something about comes first. */
export function mainFailure(failures: readonly PlayFailure[]): PlayFailure {
  return (['offline', 'expired', 'slow', 'missing', 'other'] as const).find((f) => failures.includes(f)) ?? 'other';
}
