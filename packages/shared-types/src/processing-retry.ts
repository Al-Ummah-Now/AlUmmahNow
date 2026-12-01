/**
 * Retry processing (videos admin → Media pipeline › Processing). One decision per video, made from its record by
 * api-videos (lib/processing/retry.ts) and shown to the admin as one line per video:
 *
 *   transcode_queued   the R2 transcode is queued again (failed, stalled, queued past the stall window, or the video
 *                      has no Bunny copy): the same queued, idempotent path as "Transcode again"
 *   bunny_check        Bunny holds a copy that is processing or failed: its check loop runs again now
 *   in_progress        the R2 transcode is queued or running and not stuck yet: nothing to redo
 *   waiting_upload     the file has not arrived yet: nothing to process
 *   needs_upload       no copy of the file is kept (no original, no Bunny copy): the uploader must send it again
 *   needs_reupload     marked for re-upload and no original is kept: the uploader must send it again
 *   source_changed     the kept file is not the file that was sent: the original must be imported again
 *   ready              it is ready and nothing failed: nothing to retry
 *   not_found          deleted or gone
 *   error              the retry could not be queued (the reason is in `why`)
 */
import { STALL_QUEUED_MS } from './media-troubleshoot';

export const PROCESSING_RETRY_OUTCOMES = [
  'transcode_queued',
  'bunny_check',
  'in_progress',
  'waiting_upload',
  'needs_upload',
  'needs_reupload',
  'source_changed',
  'ready',
  'not_found',
  'error',
] as const;
export type ProcessingRetryOutcome = (typeof PROCESSING_RETRY_OUTCOMES)[number];

/** Outcomes that changed something (queued work): the rest are explained, not done. */
export const PROCESSING_RETRY_DONE: ReadonlySet<ProcessingRetryOutcome> = new Set<ProcessingRetryOutcome>(['transcode_queued', 'bunny_check']);

/** One video's answer to Retry processing. */
export interface ProcessingRetryResult {
  videoId: string;
  outcome: ProcessingRetryOutcome;
  /** in_progress: which state the transcode is in */
  r2Status?: 'queued' | 'transcoding';
  /** transcode_queued: the new job */
  jobId?: string;
  /** The raw reason (English, for logs and the audit), never shown as the line itself */
  why?: string;
}

/** The path a retry of a video takes, decided from its record alone (the kept original is checked when it runs). */
export type ProcessingRetryPlan =
  | { path: 'r2'; reason: 'r2_failed' | 'r2_stalled' | 'no_bunny_copy' | 'reupload_from_original' }
  | { path: 'bunny' }
  | { path: 'none'; outcome: Exclude<ProcessingRetryOutcome, 'transcode_queued' | 'bunny_check' | 'error' | 'needs_upload'> };

/** The fields of a video record the plan reads. */
export interface ProcessingRetryInput {
  uploadStatus?: string;
  isDeleted?: boolean;
  abandoned?: unknown;
  processingIssue?: { kind?: string; code?: string; reason?: string } | null;
  r2?: { status?: string; queuedAt?: string } | null;
  /** Bunny holds a copy that counts (api-videos usableBunnyRef, and the check loop did not find it missing) */
  bunnyCopy: boolean;
}

/**
 * Which path a retry takes. Pure: the page shows it before the admin presses anything, and api-videos runs it.
 * A transcode counts as stuck when it failed, when the sweep flagged it stalled, or when it has waited for a start
 * past STALL_QUEUED_MS (the transcoder's own stall rule, shared-types media-troubleshoot.ts).
 */
export function planProcessingRetry(video: ProcessingRetryInput | null | undefined, now: number): ProcessingRetryPlan {
  if (!video || video.isDeleted || video.abandoned) return { path: 'none', outcome: 'not_found' };
  const issue = video.processingIssue ?? null;
  if (issue?.kind === 'needs_reupload' && issue.code === 'source_changed') return { path: 'none', outcome: 'source_changed' };
  if (video.uploadStatus === 'initiated' || video.uploadStatus === 'uploading') return { path: 'none', outcome: 'waiting_upload' };
  const r2 = video.r2 ?? null;
  if (r2?.status === 'failed' || r2?.status === 'cancelled') return { path: 'r2', reason: 'r2_failed' };
  if (r2?.status === 'queued' || r2?.status === 'transcoding') {
    const queuedAt = Date.parse(r2.queuedAt ?? '');
    const waitedTooLong = r2.status === 'queued' && Number.isFinite(queuedAt) && now - queuedAt > STALL_QUEUED_MS;
    if (waitedTooLong || issue?.kind === 'stalled') return { path: 'r2', reason: 'r2_stalled' };
    return { path: 'none', outcome: 'in_progress' };
  }
  if (video.uploadStatus === 'ready' || video.uploadStatus === undefined) return { path: 'none', outcome: 'ready' };
  // Marked for re-upload (by Bunny or an admin): the kept original, when there is one, makes it on R2
  if (issue?.kind === 'needs_reupload') return { path: 'r2', reason: 'reupload_from_original' };
  if (!video.bunnyCopy) return { path: 'r2', reason: 'no_bunny_copy' };
  return { path: 'bunny' };
}

/** Retry all in a filter (admin job 'processing.retry-all'): at most this many videos, collected when it starts. */
export const PROCESSING_RETRY_ALL_MAX = 1000;
