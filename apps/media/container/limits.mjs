/**
 * The uploader's plan limits a transcode job carries (#1429). The Worker sends `maxDurationSeconds`
 * (the plan's longest video) when the plan has one; the job refuses a longer source right after the
 * probe, before anything is encoded, with the fatal error `too_long`.
 */

/** True when `seconds` (the probed duration) is over `max`, with one second of slack (containers round). */
export function tooLong(seconds, max) {
	return typeof max === 'number' && Number.isFinite(max) && max > 0 && Number.isFinite(seconds) && seconds > max + 1;
}
