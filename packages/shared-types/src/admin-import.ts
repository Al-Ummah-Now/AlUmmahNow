/**
 * The Imports view of the videos admin (wiki TOOLS-ADMIN TA-8): import batches made by Admin Tools,
 * their files, and what became of each file on the server — the video, the sidecars the attach job
 * puts on it, and its captions per language. admin-api /api/admin/import/* (imports:manage).
 */
import type { AdminJob, AdminJobStatus } from './admin-content';
import type { CaptionJobError } from './caption-jobs';
import type { VideoProcessingStatus } from './video';

/** A file's state in its batch: the app opened its upload, sent all of it, or gave up on it. */
export const IMPORT_ITEM_STATES = ['initiated', 'uploaded', 'failed'] as const;
export type ImportItemState = (typeof IMPORT_ITEM_STATES)[number];

export interface AdminImportBatch {
  id: string;
  channelId: string;
  name: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Files per state (the list only) */
  counts?: Partial<Record<ImportItemState, number>>;
  /** The channel's name, when it could be read (the list and the batch) */
  channelName?: string | null;
}

export interface AdminImportItem {
  id: string;
  batchId: string;
  channelId: string;
  sha256: string;
  fileName: string;
  fileSize: number;
  videoId: string | null;
  state: ImportItemState;
  /** Why the app gave up on the file (its own words, from POST /items/:id/failed) */
  error: string | null;
  attachJobId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** The parts of a file's sidecars, in the order the attach job puts them on. */
export const IMPORT_SIDECAR_PARTS = ['original_date', 'captions', 'playlist', 'chapters', 'thumbnail', 'schedule'] as const;
export type ImportSidecarPart = (typeof IMPORT_SIDECAR_PARTS)[number];

/**
 * A caption language of an imported video:
 *   working    a caption job is drafting or translating it
 *   failed     its last caption job failed (`error`)
 *   published  a track is live (`origin`: uploaded with the file, or published from a machine draft)
 *   draft      a machine draft waits for a person to publish it
 */
export const IMPORT_CAPTION_STATES = ['working', 'failed', 'published', 'draft'] as const;
export type ImportCaptionState = (typeof IMPORT_CAPTION_STATES)[number];
export interface ImportCaptionStatus {
  language: string;
  state: ImportCaptionState;
  /** transcribe or translate: the caption job behind a working, failed or draft language */
  job?: 'transcribe' | 'translate';
  error?: CaptionJobError;
  origin?: 'upload' | 'machine' | 'machine_edited';
}

export interface ImportCaptionFailure {
  language: string;
  reason: string;
}

/** What the server did with one imported file (api-videos POST /admin/import/status). */
export interface AdminImportItemStatus {
  videoId: string;
  /** null: the video is gone */
  video: { title: string; processingStatus: VideoProcessingStatus | null; isDeleted: boolean; needsReupload?: boolean } | null;
  /** The video could not be read just now: `video` is null, but it may well be there */
  unreadable?: boolean;
  /** The sidecars' attach job; null when the file came without sidecars */
  attach: {
    jobId: string;
    status: AdminJobStatus;
    attempts: number;
    maxAttempts: number;
    nextRunAt: string | null;
    lastError: string | null;
    /** What came with the file (older jobs: unknown, so only `done` is shown) */
    sent: ImportSidecarPart[] | null;
    done: ImportSidecarPart[];
    /** Sidecars skipped as unusable (the job's own words) */
    warnings: string[];
    captionFailures?: ImportCaptionFailure[];
  } | null;
  captions: ImportCaptionStatus[];
}

/**
 * A video of a channel, however it was uploaded, with what is known about its file (admin-api GET
 * /api/admin/import/channels/:id/videos).
 *   video  there; needs_file: its bytes did not arrive as sent; unfinished: never uploaded whole; unknown: not readable just now
 */
export interface AdminImportChannelVideo {
  videoId: string;
  video: 'there' | 'needs_file' | 'unfinished' | 'unknown';
  fileSize?: number;
  fileName?: string;
  /** SHA-256 of the file's first and last MiB (the whole file up to 2 MiB) */
  edgeHash?: string;
  sha256?: string;
  durationSeconds?: number;
  /** Only when the size is not known */
  title?: string;
  /** Its original is kept, so its edgeHash can be asked for (POST …/edge-hashes) */
  hasOriginal?: boolean;
}

/** pending: ask again; none: there is no original, or it could not be read. */
export interface AdminImportEdgeHashes {
  videos: { videoId: string; state: 'known' | 'pending' | 'none'; edgeHash?: string }[];
}

/** Files a batch page shows at once (and the most the status lookup takes). */
export const ADMIN_IMPORT_PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// Original publish dates of videos that are already imported (admin job 'import.original-dates')
// ---------------------------------------------------------------------------

/** Imported videos one run takes at most. */
export const ORIGINAL_DATES_MAX_VIDEOS = 20_000;
/** Videos of a list a page shows, unless asked for another number. */
export const ORIGINAL_DATES_PAGE_SIZE = 50;

/** check: compares and changes nothing. apply: what the check found. undo: the dates from before. */
export type OriginalDatesPhase = 'check' | 'apply' | 'undo';

/**
 * What a check found for a video:
 *   change    its original date is known and is not its date yet
 *   right     it has its original date
 *   chosen    a person gave it its date here (a schedule or a premiere)
 *   unknown   no original date was sent with it
 *   gone      it was deleted, or is no longer in the channel
 */
export const ORIGINAL_DATE_STATES = ['change', 'right', 'chosen', 'unknown', 'gone'] as const;
export type OriginalDateState = (typeof ORIGINAL_DATE_STATES)[number];
/** The lists a run shows; `kept` are those whose date changed between two steps, so they were left alone. */
export const ORIGINAL_DATE_LISTS = ['change', 'chosen', 'unknown', 'kept'] as const;
export type OriginalDateList = (typeof ORIGINAL_DATE_LISTS)[number];

export interface OriginalDatesRun {
  id: string;
  channelId: string;
  /** One batch of the channel; null: all of its imports */
  batchId: string | null;
  phase: OriginalDatesPhase;
  /** Dates a person chose here were changed too */
  includeChosen: boolean;
  total: number;
  counts: Record<OriginalDateState, number>;
  /** Of `chosen`, those a run may change when asked to: released, with a known other date */
  chosenChangeable: number;
  /** What apply changed; what undo put back; what either left alone because its date changed meanwhile */
  changed: number;
  restored: number;
  kept: number;
  job: Pick<AdminJob, 'id' | 'kind' | 'status' | 'attempts' | 'maxAttempts' | 'nextRunAt' | 'lastError' | 'actorId' | 'createdAt' | 'updatedAt'>;
}

export interface OriginalDateItem {
  videoId: string;
  title: string | null;
  /** The file it was imported from (admin-api adds it) */
  fileName?: string | null;
  /** Its date before, and its original date */
  from: string | null;
  date: string | null;
}

export interface OriginalDatesView {
  run: OriginalDatesRun | null;
  /** What it is about, by name (admin-api adds both) */
  channelName?: string | null;
  batch?: { name: string | null; createdAt: string };
  list?: { name: OriginalDateList; items: OriginalDateItem[]; total: number; offset: number };
}
