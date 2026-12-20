/**
 * "Transcribe videos without captions" (AUN-CAPTIONS §5.1, owner 2026-12-20): one queued admin job
 * per run starts the ordinary caption job of every listed video. Same minutes, refunds and daily
 * budget waits as a transcription started on one video. Studio: POST /api/videos/bulk/transcribe;
 * videos admin: the channel page (admin-api /api/content/channels/:id/transcribe-missing).
 */
import type { AdminJobStatus } from './admin-content';
import type { CaptionJobError, CaptionJobStatus } from './caption-jobs';
import type { CaptionMinutesUsage } from './caption-minutes';

export const BULK_TRANSCRIBE_JOB = 'video.transcribe-missing' as const;
/** Videos one run takes; a longer list continues with another run */
export const BULK_TRANSCRIBE_LIMIT = 2000;
/** Videos the preview checks per request */
export const BULK_TRANSCRIBE_PREVIEW_PAGE = 50;
/** Rows of a run's status answer */
export const BULK_TRANSCRIBE_STATUS_PAGE = 20;
/** Each video's language is detected from its own speech */
export const BULK_TRANSCRIBE_AUTO = 'auto' as const;

/** A video with no caption track, no draft and no caption job at work, ready to transcribe. */
export interface BulkTranscribeCandidate {
  videoId: string;
  title: string;
  titleLocalized?: Record<string, string>;
  durationSeconds: number;
  /** Caption minutes it takes */
  minutes: number;
  isShort: boolean;
}

export interface BulkTranscribePreview {
  /** The payer's caption minutes: the channel owner's tier and grants */
  usage: CaptionMinutesUsage;
  items: BulkTranscribeCandidate[];
  /** Videos of this page without captions that can't be transcribed yet (still processing, failed, or no known length) */
  notReady: number;
  /** Videos of this page looked at */
  checked: number;
  nextCursor: string | null;
  /** False while the channel's video index is being repaired: some videos may be missing */
  indexComplete: boolean;
}

/**
 * Which candidates fit in the minutes left, in their order: one that is too long is skipped and the
 * ones after it are still tried. The job makes the same decision again as it goes.
 */
export function planBulkTranscribe<T extends { minutes: number }>(
  items: readonly T[],
  usage: Pick<CaptionMinutesUsage, 'unlimited' | 'remaining'>,
): { fit: T[]; skipped: T[]; minutes: number; totalMinutes: number } {
  let left = usage.unlimited ? Infinity : Math.max(0, usage.remaining ?? 0);
  const fit: T[] = [];
  const skipped: T[] = [];
  let minutes = 0;
  for (const item of items) {
    if (item.minutes <= left) {
      fit.push(item);
      left -= item.minutes;
      minutes += item.minutes;
    } else skipped.push(item);
  }
  return { fit, skipped, minutes, totalMinutes: items.reduce((n, i) => n + i.minutes, 0) };
}

/** What the run decided about a video (stored in the job's result). */
export type BulkTranscribeOutcome = 'started' | 'has_captions' | 'no_minutes' | 'not_ready' | 'unavailable' | 'failed';
export interface BulkTranscribeResultItem {
  videoId: string;
  status: BulkTranscribeOutcome;
  /** started: the video's own caption job, which its live state is read from */
  captionJobId?: string;
}

/** A video's state as Studio and the admin show it, problems first. */
export const BULK_TRANSCRIBE_STATES = ['failed', 'no_minutes', 'running', 'waiting_budget', 'queued', 'waiting', 'ready', 'cancelled', 'not_ready', 'unavailable', 'has_captions'] as const;
export type BulkTranscribeState = (typeof BULK_TRANSCRIBE_STATES)[number];

/** A caption job's status as one of the states above. */
export function bulkTranscribeStateOf(status: CaptionJobStatus): BulkTranscribeState {
  switch (status) {
    case 'queued':
    case 'waiting_budget':
    case 'ready':
    case 'failed':
    case 'cancelled':
      return status;
    default:
      return 'running';
  }
}

/** Failures that would only happen again: no Retry for them. */
export const BULK_TRANSCRIBE_FINAL_ERRORS: readonly CaptionJobError[] = ['no_speech', 'language_unsupported', 'video_gone'];

export interface BulkTranscribeItem {
  videoId: string;
  title: string | null;
  titleLocalized?: Record<string, string>;
  state: BulkTranscribeState;
  /** The language heard (or chosen), once the video's job has it */
  language: string | null;
  error: CaptionJobError | null;
}

export interface BulkTranscribeRun {
  id: string;
  /** The run itself: it ends once every video's own job is queued */
  status: AdminJobStatus;
  createdAt: string;
  /** `auto`, or the language chosen for every video */
  language: string;
  total: number;
  counts: Record<BulkTranscribeState, number>;
  /** Something is still waiting or being transcribed */
  active: boolean;
  /** Videos Retry would start again */
  retryable: number;
  items: BulkTranscribeItem[];
  nextOffset: number | null;
}

export type BulkTranscribeRequest =
  | { action: 'preview'; channelId: string; cursor?: string }
  | { action: 'start'; channelId: string; operationId: string; language: string; videoIds: string[] }
  | { action: 'status'; channelId: string; jobId?: string; offset?: number }
  | { action: 'retry'; channelId: string; jobId: string };

export interface BulkTranscribeResponse {
  preview?: BulkTranscribePreview;
  /** null: the channel has had no run */
  run?: BulkTranscribeRun | null;
  /** start: a run was already at work on this channel, and this is it */
  existing?: boolean;
}
