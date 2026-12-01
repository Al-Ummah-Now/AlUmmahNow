import { formatNumber, type MessageKey } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { parseJobFilter, type JobFilter } from '../metrics';
import type { BunnyState, ProcessingCheckState, ProcessingIssueKind, ThumbnailOutcome, ThumbnailRun } from '@/lib/api/types';

type T = (key: MessageKey, params?: Record<string, string | number>) => string;

export const PROCESSING_FILTERS = ['stuck', 'transcoding', 'queued', 'processing', 'failed', 'r2_failed', 'stalled', 'needs_reupload', 'flagged', 'all'] as const;
export type ProcessingFilter = (typeof PROCESSING_FILTERS)[number];

export const FILTER_LABEL: Record<ProcessingFilter, MessageKey> = {
  stuck: 'processing.filterStuck',
  transcoding: 'processing.chipTranscoding',
  queued: 'processing.chipQueued',
  flagged: 'processing.chipFlagged',
  processing: 'processing.filterProcessing',
  failed: 'processing.filterFailed',
  r2_failed: 'processing.filterR2Failed',
  stalled: 'processing.filterStalled',
  needs_reupload: 'processing.filterNeedsReupload',
  all: 'processing.filterAll',
};

export function parseFilter(value: string | string[] | undefined): ProcessingFilter {
  const v = Array.isArray(value) ? value[0] : value;
  return (PROCESSING_FILTERS as readonly string[]).includes(v ?? '') ? (v as ProcessingFilter) : 'stuck';
}

const STATUS_LABEL: Record<string, MessageKey> = {
  initiated: 'processing.statusInitiated',
  uploading: 'processing.statusUploading',
  processing: 'processing.statusProcessing',
  ready: 'processing.statusReady',
  failed: 'processing.statusFailed',
};

export function ourStatusLabel(t: T, status?: string): string {
  return status && STATUS_LABEL[status] ? t(STATUS_LABEL[status]) : t('processing.statusReady');
}

/** Bunny video status (0 Created … 4 Finished, 5 Error, 6 UploadFailed, 7+ playable) */
export function bunnyLabel(t: T, bunny: BunnyState | null | undefined): string {
  if (bunny === null) return t('processing.bunnyMissing');
  if (!bunny || bunny.error || bunny.status === undefined) return t('processing.bunnyUnknown');
  const s = bunny.status;
  if (s >= 7) return t('processing.bunnyPlayable');
  const key = `processing.bunnyStatus${s}` as MessageKey;
  return t(key, { progress: bunny.encodeProgress ?? 0 });
}

export const ISSUE_LABEL: Record<ProcessingIssueKind, MessageKey> = {
  encode_failed: 'processing.issueEncodeFailed',
  needs_reupload: 'processing.issueNeedsReupload',
  stalled: 'processing.issueStalled',
};

export const OUTCOME_LABEL: Record<string, MessageKey> = {
  ready: 'processing.outcomeReady',
  failed: 'processing.outcomeFailed',
  needs_reupload: 'processing.outcomeNeedsReupload',
  stalled: 'processing.outcomeStalled',
  pending: 'processing.outcomePending',
};

export function checkLabel(t: T, check: ProcessingCheckState | null, format: (d: string) => string): string {
  if (!check) return t('processing.checkNone');
  if (check.finishedAt) return t('processing.checkDone', { outcome: check.outcome && OUTCOME_LABEL[check.outcome] ? t(OUTCOME_LABEL[check.outcome]) : check.outcome ?? '' });
  return t('processing.checkActive', { attempt: check.attempt + 1, date: check.nextCheckAt ? format(check.nextCheckAt) : '' });
}

export const RUN_STATUS_LABEL: Record<ThumbnailRun['status'], MessageKey> = {
  queued: 'processing.runQueued',
  running: 'processing.runRunning',
  retrying: 'processing.runRetrying',
  succeeded: 'processing.runSucceeded',
  failed: 'processing.runFailed',
};

export const THUMB_OUTCOME_LABEL: Record<ThumbnailOutcome, MessageKey> = {
  ok: 'processing.thumbOk',
  replaced: 'processing.thumbReplaced',
  would_replace: 'processing.thumbWouldReplace',
  flagged: 'processing.thumbFlagged',
  skipped: 'processing.thumbSkipped',
  error: 'processing.thumbError',
};

/** Outcome counts in a fixed order, skipping zeros: "Would replace 3 · Needs a new thumbnail 1". */
/** "Would replace 22 • Matches 1,270", the counts in the reader's digits («مطابقة ١٢٧٠») */
export function thumbCounts(t: T, counts: Partial<Record<ThumbnailOutcome, number>> | undefined, locale: Locale = 'en'): string {
  const order: ThumbnailOutcome[] = ['replaced', 'would_replace', 'flagged', 'error', 'skipped', 'ok'];
  return order
    .filter((o) => (counts?.[o] ?? 0) > 0)
    .map((o) => `${t(THUMB_OUTCOME_LABEL[o])} ${formatNumber(counts?.[o] ?? 0, locale)}`)
    .join(t('common.sep'));
}

/**
 * What Media › Processing lists: videos by their upload state (`?status=`, the old Processing page's filters) or by
 * their R2 transcode (`?job=`, the old Delivery › Transcodes filter, "Transcode history"). State chips pick the first; an older `?show=` link
 * (`job:` for the transcodes) still opens its view. Both are lists of videos, as media_jobs holds one transcode per video.
 */
export type ProcessingView = { kind: 'upload'; filter: ProcessingFilter } | { kind: 'job'; status: JobFilter };

export const JOB_OPTION_PREFIX = 'job:';

export function parseView(params: Record<string, string | string[] | undefined>): ProcessingView {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const show = one(params.show);
  if (show?.startsWith(JOB_OPTION_PREFIX)) return { kind: 'job', status: parseJobFilter(show.slice(JOB_OPTION_PREFIX.length)) };
  if (show) return { kind: 'upload', filter: parseFilter(show) };
  const job = one(params.job);
  if (job !== undefined) return { kind: 'job', status: parseJobFilter(job) };
  return { kind: 'upload', filter: parseFilter(params.status) };
}

/** Filters "Retry all in this view" takes (api-videos /internal/processing/retry-all) */
export const RETRY_ALL_FILTERS: ReadonlySet<ProcessingFilter> = new Set<ProcessingFilter>(['stuck', 'transcoding', 'queued', 'processing', 'failed', 'r2_failed', 'stalled', 'needs_reupload', 'flagged']);

/** Whether a view lists ready videos too (All, or the ready transcodes): its heading then names every video, not only those not ready or failed. */
export function listsReadyVideos(view: ProcessingView): boolean {
  return view.kind === 'job' ? view.status === 'all' || view.status === 'ready' : view.filter === 'all';
}

/** The query that opens a view (kept in links and paging). */
export function viewQuery(view: ProcessingView): Record<string, string> {
  return view.kind === 'job' ? { job: view.status } : { status: view.filter };
}
