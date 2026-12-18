/**
 * "Make missing MP4s (most viewed first)": the admin-started run that gives every public video without its
 * progressive MP4 the remux-only job (api-videos lib/media/mp4-missing.ts, apps/media Transcoder.remuxMp4),
 * most viewed first. Super admins start it on the videos admin's Media › Progressive MP4s tab; it is safe to
 * start twice (a running run is returned, and each video is queued at most once per claim window).
 */

/** Errors page needs-action key of a video whose remux gave up (api-videos applyMp4Event). */
export const mp4NeedsActionKey = (videoId: string): string => `media-mp4:${videoId}`;

/** Run ids start with this, so a job's outcome is recorded only for an admin run. */
export const MP4_MISSING_RUN_PREFIX = 'mp4m-';

export interface Mp4MissingCounts {
	/** Public videos looked at */
	scanned: number;
	/** Remux jobs this run queued */
	queued: number;
	/** Already claimed by another request within the claim window (X's stream, a Retry, an earlier run) */
	alreadyQueued: number;
	/** Have their MP4 */
	hasMp4: number;
	/** No ready rendition, deleted or gone */
	skipped: number;
}

export interface Mp4MissingFailure {
	videoId: string;
	title: string | null;
	at: string;
	/** The Errors page item with Retry */
	errorKey: string;
	/** admin-api: the item's Errors group (to open) and its status, once the report has landed */
	errorGroupId?: string;
	errorStatus?: string;
}

export interface Mp4MissingOutcomes {
	done: number;
	failed: number;
	/** Queued, neither done nor failed yet */
	pending: number;
}

export interface Mp4MissingRun {
	runId: string;
	status: 'running' | 'done';
	startedAt: string;
	updatedAt: string;
	finishedAt?: string;
	startedBy: string;
	counts: Mp4MissingCounts;
	/** GET: what became of the queued jobs */
	outcomes?: Mp4MissingOutcomes;
	/** GET: the failed ones, at most MP4_MISSING_MAX_FAILURES */
	failures?: Mp4MissingFailure[];
}

export const MP4_MISSING_MAX_FAILURES = 100;

export const emptyMp4MissingCounts = (): Mp4MissingCounts => ({ scanned: 0, queued: 0, alreadyQueued: 0, hasMp4: 0, skipped: 0 });
