/** How long an unfinished upload is kept (docs/media-delivery/SLOW-UPLOADS.md). */

const DAY_MS = 24 * 3600 * 1000;

/** An unfinished upload stays this long after its last byte (or any other sign of life). */
export const KEEP_UPLOAD_MS = 14 * DAY_MS;
/** Its creator is told this long before it is removed. */
export const WARN_BEFORE_MS = 2 * DAY_MS;
/** Upload sessions outlast the upload itself; after that the copy on the video's record still answers. */
export const UPLOAD_SESSION_TTL_SECONDS = (KEEP_UPLOAD_MS + DAY_MS) / 1000;

/** What decides an unfinished upload's last day. Only while automatic deletion is on: without it nothing is promised and nothing goes. */
export interface KeepClock {
	/** The newest byte or other sign of life */
	last: number;
	/** When automatic deletion was turned on: nobody is told less than 2 days before */
	liveSince: number;
	/** When its creator was told; one from before the last byte, or before deletion was turned on, no longer counts */
	warnedAt?: number | null;
}

export const wasTold = ({ last, liveSince, warnedAt }: KeepClock): boolean => !!warnedAt && warnedAt > last && warnedAt >= liveSince;

/** The last day to finish it, as a date in UTC. */
export function lastDayOf(clock: KeepClock): number {
	const from = Math.max(clock.last + KEEP_UPLOAD_MS, clock.liveSince + WARN_BEFORE_MS, wasTold(clock) ? clock.warnedAt! + WARN_BEFORE_MS : 0);
	return Math.floor(from / DAY_MS) * DAY_MS;
}

/** When it may go: that day is over everywhere on earth. */
export function removableAt(clock: KeepClock): number {
	return lastDayOf(clock) + 1.5 * DAY_MS;
}
