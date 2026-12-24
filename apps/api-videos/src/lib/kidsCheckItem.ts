import { kidsCheckNeedsActionKey, resolveNeedsAction, type ErrorReporterEnv } from '@al-ummah/shared-types';

/** The video of a kids check that failed was deleted, hidden or is no longer for kids: nothing is left to retry on the Errors page. */
export function closeKidsCheckItem(env: object, videoId: string, waitUntil?: (promise: Promise<unknown>) => void): void {
	resolveNeedsAction(env as ErrorReporterEnv, waitUntil && { waitUntil }, [kidsCheckNeedsActionKey(videoId)]);
}
