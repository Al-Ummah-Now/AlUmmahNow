/**
 * The kept original is not the file that was sent: the transcode compares it with the importer's
 * SHA-256 (apps/media/container/source-facts.mjs) and fails with `source_changed`.
 *
 *   a copy of the video is ready   it keeps playing; admins are told (Errors page), nothing else changes
 *   nothing is ready yet           failed + needs_reupload with this code; Bunny's copy, made of the same
 *                                  bytes, takes no part any more (its ref stays, failed), and only an admin's
 *                                  import sends the file again, to our own target. Bunny's copy is deleted
 *                                  once that replacement is ready (r2-delivery.ts applyJobEvent).
 */
import type { VideoMediaProviders } from '@al-ummah/shared-types';
import { bunnyRef } from './providers/bunny';

export const SOURCE_CHANGED = 'source_changed';
export const SOURCE_CHANGED_REASON = 'The uploaded file is not the file that was sent';

/** A transcode's error that says so. */
export const isSourceChangedError = (error: string | null | undefined): boolean => /^source_changed\b/.test(error ?? '');

/** The record waits for an admin's import to send its file again. */
export function isSourceChanged(video: unknown): boolean {
	const issue = (video as { processingIssue?: unknown } | null | undefined)?.processingIssue as { kind?: string; code?: string } | null | undefined;
	return issue?.kind === 'needs_reupload' && issue.code === SOURCE_CHANGED;
}

/**
 * Refused as longer than the owner's plan allows (#1429, uploads/too-long.ts): closed like a changed
 * source. Neither provider publishes it, no upload step reopens it, and only a Processing retry (which
 * clears the issue and reads the plan again) gives it another go.
 */
export const TOO_LONG = 'too_long';
export function isTooLongRefused(video: unknown): boolean {
	const issue = (video as { processingIssue?: unknown } | null | undefined)?.processingIssue as { code?: string } | null | undefined;
	return issue?.code === TOO_LONG;
}

/** No upload step may go on with it: its bytes were not the file, or it was refused as too long. */
export const isUploadClosed = (video: unknown): boolean => isSourceChanged(video) || isTooLongRefused(video);

/**
 * Bunny's copy is never read, played or uploaded to: its bytes were not the file (source_changed), or
 * the video was refused as too long (its copy is being deleted).
 */
export function bunnyCopyRefused(video: unknown): boolean {
	// A record without media (Bunny's GUID is the video id) still refused as too long: its copy is gone too
	if (isTooLongRefused(video)) return true;
	const bunny = (video as { media?: VideoMediaProviders } | null | undefined)?.media?.providers.bunny;
	return bunny?.status === 'failed' && (bunny.error === SOURCE_CHANGED || bunny.error === TOO_LONG);
}

/** Bunny lost this upload and gets the file again from our own storage (uploads/bunny-lost.ts). */
export interface BunnyCopyWait {
	/** The upload whose parts are the file */
	uploadKey: string;
	fileSize: number;
	lostAt: string;
}

/** Bunny holds nothing of this video yet: the queued send gives it the file. */
export function waitsForBunny(video: unknown): BunnyCopyWait | null {
	const wait = (video as { bunnyCopy?: BunnyCopyWait } | null | undefined)?.bunnyCopy;
	return wait && !bunnyCopyRefused(video) ? wait : null;
}

/** Bunny's GUID of a copy that counts; null when Bunny holds none, one that is refused, or gets the file again first. */
export const usableBunnyRef = (video: unknown): string | null => (bunnyCopyRefused(video) || waitsForBunny(video) ? null : bunnyRef(video as never));
