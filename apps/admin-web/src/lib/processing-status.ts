/**
 * Media pipeline › Processing (owner 2026-12-01: "processing page needs an overhaul"): one plain status per video,
 * in words, and the one next step for it. R2 is the main path; Bunny's state, the R2 job and the check loop stay
 * behind each row's Details. Pure, server and client safe; shared by the page, its rows and their tests.
 *
 *   Uploading · Waiting for upload · Transcoding 62% · Queued for 12 min · Stalled since … · Failed (why) ·
 *   Needs re-upload · Ready on Bunny only · R2 failed, plays from Bunny · Processing on Bunny 40% · Ready
 */
import { STALL_QUEUED_MS, transcodeErrorReason, type ProcessingRetryOutcome, type ProcessingRetryPlan, type ProcessingRetryResult, type VideoFailure } from '@al-ummah/shared-types';
import type { MediaJob, ProcessingVideoRow } from '@/lib/api/types';
import { formatDuration, type MessageKey, type Translator } from '@/i18n/translate';
import type { Locale } from '@/i18n/config';
import { failureReasonLabel } from '@/lib/video-failure';
import { REASON_LABEL } from '@/lib/media/transcode-reason';

export type ProcessingStateKind =
  | 'uploading'
  | 'waiting_upload'
  | 'transcoding'
  | 'queued'
  | 'stalled'
  | 'failed'
  | 'needs_reupload'
  | 'ready_bunny_only'
  | 'r2_failed_plays'
  | 'bunny_processing'
  | 'processing'
  | 'ready';

/** How the status reads at a glance (the badge's colour family) */
export type ProcessingTone = 'progress' | 'waiting' | 'warning' | 'danger' | 'ok';

export interface ProcessingState {
  kind: ProcessingStateKind;
  tone: ProcessingTone;
  /** The status in words; a `{date}` in it is filled with `since` as a local time */
  label: string;
  /** Why it failed or what it waits for, in words; null when the label says it all */
  why: string | null;
  /** When it stalled (`{date}` in the label) */
  since: string | null;
}

/** The one next step a row offers */
export type ProcessingNextStep = 'retry' | 'check_bunny' | 'mark_failed' | 'logs' | 'ask_uploader' | 'wait' | 'none';

export interface ProcessingStateInput {
  row: ProcessingVideoRow;
  job?: MediaJob | null;
  failure?: VideoFailure | null;
  now: number;
  /** "12 min", in the reader's digits */
  duration: (seconds: number) => string;
  /** "62%", in the reader's digits */
  percent: (ratio: number) => string;
}

const TONE: Record<ProcessingStateKind, ProcessingTone> = {
  uploading: 'waiting',
  waiting_upload: 'waiting',
  transcoding: 'progress',
  queued: 'waiting',
  stalled: 'warning',
  failed: 'danger',
  needs_reupload: 'danger',
  ready_bunny_only: 'ok',
  r2_failed_plays: 'warning',
  bunny_processing: 'progress',
  processing: 'progress',
  ready: 'ok',
};

/** A transcode's state from the record (newest) or, for an older api-videos, the job row. */
function r2Of(row: ProcessingVideoRow, job: MediaJob | null | undefined) {
  if (row.r2) return row.r2;
  if (job) return { status: job.status, progress: null, queuedAt: job.queued_at, startedAt: job.started_at, failedAt: job.failed_at };
  if (row.r2Status) return { status: row.r2Status, progress: null, queuedAt: null, startedAt: null, failedAt: null };
  return null;
}

/** Why a video failed, in words: the transcoder's reason, else the failure explained for the Errors page. */
function failedWhy(t: Translator, job: MediaJob | null | undefined, failure: VideoFailure | null | undefined): string | null {
  const reason = transcodeErrorReason(job?.error ?? null);
  if (reason && reason !== 'unknown') return t(REASON_LABEL[reason]);
  if (failure) return t(failureReasonLabel(failure.reason, failure.where));
  return null;
}

export function processingState(t: Translator, { row, job, failure, now, duration, percent }: ProcessingStateInput): ProcessingState {
  const r2 = r2Of(row, job);
  const issue = row.processingIssue;
  const make = (kind: ProcessingStateKind, label: string, why: string | null = null, since: string | null = null): ProcessingState => ({ kind, tone: TONE[kind], label, why, since });

  if (row.uploadStatus === 'initiated') return make('waiting_upload', t('processing.stateWaitingUpload'));
  if (row.uploadStatus === 'uploading') return make('uploading', t('processing.stateUploading'));
  if (issue?.kind === 'needs_reupload') return make('needs_reupload', t('processing.stateNeedsReupload'), failure ? t(failureReasonLabel(failure.reason, failure.where)) : null);

  if (r2?.status === 'queued' || r2?.status === 'transcoding') {
    const queuedAt = Date.parse(r2.queuedAt ?? '');
    const waited = Number.isFinite(queuedAt) ? Math.max(0, now - queuedAt) : null;
    if (issue?.kind === 'stalled' || (r2.status === 'queued' && waited !== null && waited > STALL_QUEUED_MS)) {
      return make('stalled', t('processing.stateStalled'), null, issue?.kind === 'stalled' ? issue.at : r2.queuedAt);
    }
    if (r2.status === 'transcoding') {
      return make('transcoding', typeof r2.progress === 'number' ? t('processing.stateTranscoding', { percent: percent(r2.progress) }) : t('processing.stateTranscodingStarted'));
    }
    // Under a minute it is just "Queued", never "Queued for 0 seconds"
    return make('queued', waited === null || waited < 60_000 ? t('processing.stateQueuedNow') : t('processing.stateQueued', { duration: duration(Math.round(waited / 1000)) }));
  }
  if (issue?.kind === 'stalled') return make('stalled', t('processing.stateStalled'), null, issue.at);

  if (r2?.status === 'failed' || r2?.status === 'cancelled') {
    if (row.uploadStatus === 'ready' || row.uploadStatus === undefined) return make('r2_failed_plays', t('processing.stateR2FailedPlays'), failedWhy(t, job, failure));
    return make('failed', t('processing.stateFailed'), failedWhy(t, job, failure));
  }
  if (row.uploadStatus === 'failed') return make('failed', t('processing.stateFailed'), failedWhy(t, job, failure) ?? (issue?.kind === 'encode_failed' ? t('processing.issueEncodeFailed') : null));

  if (row.uploadStatus === 'ready' || row.uploadStatus === undefined) {
    return r2 === null && row.bunny !== null ? make('ready_bunny_only', t('processing.stateReadyBunnyOnly')) : make('ready', t('processing.stateReady'));
  }
  // Processing without an R2 transcode: Bunny's encode is what runs
  if (row.bunny) {
    const progress = row.bunny.encodeProgress;
    return make('bunny_processing', typeof progress === 'number' && progress > 0 ? t('processing.stateBunnyProcessing', { percent: percent(progress / 100) }) : t('processing.stateBunnyProcessingStarted'));
  }
  return make('processing', t('processing.stateProcessing'));
}

/** A wait in words to the minute ("12 minutes", "2 hours 5 minutes"; seconds only under a minute), in the reader's forms. */
export function waitWords(seconds: number, locale: Locale): string {
  const s = Math.max(0, Math.floor(seconds));
  return formatDuration(s >= 60 ? s - (s % 60) : s, locale);
}

/** Uploads still not in after this long can be marked failed (the uploader is told) */
export const UPLOAD_GIVE_UP_MS = 24 * 60 * 60 * 1000;

/** The row's next step: what Retry would do (api-videos' plan), else what is left to the admin or the uploader. */
export function nextStep(state: ProcessingState, row: ProcessingVideoRow, now: number): ProcessingNextStep {
  const plan: ProcessingRetryPlan | undefined = row.retryPlan;
  if (state.kind === 'transcoding' || state.kind === 'queued') return 'logs';
  if (plan?.path === 'r2') return 'retry';
  if (plan?.path === 'bunny') return 'check_bunny';
  if (plan?.path === 'none') {
    if (plan.outcome === 'in_progress') return 'logs';
    if (plan.outcome === 'waiting_upload') {
      const created = Date.parse(row.dateCreated ?? '');
      return Number.isFinite(created) && now - created > UPLOAD_GIVE_UP_MS ? 'mark_failed' : 'wait';
    }
    if (plan.outcome === 'source_changed' || plan.outcome === 'needs_reupload') return 'ask_uploader';
    return 'none';
  }
  // An older api-videos without plans: what the state says
  if (state.kind === 'failed' || state.kind === 'stalled' || state.kind === 'r2_failed_plays') return 'retry';
  if (state.kind === 'needs_reupload') return 'ask_uploader';
  return 'none';
}

export const NEXT_STEP_LABEL: Record<ProcessingNextStep, MessageKey> = {
  retry: 'processing.nextRetry',
  check_bunny: 'processing.nextCheckBunny',
  mark_failed: 'processing.markFailed',
  logs: 'processing.nextLogs',
  ask_uploader: 'processing.nextAskUploader',
  wait: 'processing.nextWait',
  none: 'processing.nextNone',
};

/** One video's answer to Retry processing, in words. */
export const RETRY_OUTCOME_LABEL: Record<ProcessingRetryOutcome, MessageKey> = {
  transcode_queued: 'processing.retryOutcomeTranscodeQueued',
  bunny_check: 'processing.retryOutcomeBunnyCheck',
  in_progress: 'processing.retryOutcomeInProgress',
  waiting_upload: 'processing.retryOutcomeWaitingUpload',
  needs_upload: 'processing.retryOutcomeNeedsUpload',
  needs_reupload: 'processing.retryOutcomeNeedsReupload',
  source_changed: 'processing.retryOutcomeSourceChanged',
  ready: 'processing.retryOutcomeReady',
  not_found: 'processing.retryOutcomeNotFound',
  error: 'processing.retryOutcomeError',
};

/** "Retried 2 of 3; 1 could not be retried (see each video)", in the reader's words and digits. */
export function retrySummary(t: Translator, results: readonly Pick<ProcessingRetryResult, 'outcome'>[]): string {
  const done = results.filter((r) => retryOutcomeTone(r.outcome) === 'done').length;
  const rest = results.length - done;
  return rest ? t('processing.retriedSome', { done, total: results.length, rest }) : t('processing.retriedAll', { count: done });
}

export function retryOutcomeText(t: Translator, result: Pick<ProcessingRetryResult, 'outcome' | 'r2Status'>): string {
  if (result.outcome === 'in_progress' && result.r2Status === 'transcoding') return t('processing.retryOutcomeInProgressRunning');
  return t(RETRY_OUTCOME_LABEL[result.outcome] ?? 'processing.retryOutcomeError');
}

/** How a result line reads: done (queued work), explained (nothing to do), or a failure */
export function retryOutcomeTone(outcome: ProcessingRetryOutcome): 'done' | 'explained' | 'error' {
  if (outcome === 'transcode_queued' || outcome === 'bunny_check') return 'done';
  return outcome === 'error' ? 'error' : 'explained';
}

/** The filters shown as chips, in order (All = not ready, flagged or failed) */
export const CHIP_FILTERS = ['stuck', 'transcoding', 'queued', 'stalled', 'failed', 'needs_reupload', 'flagged'] as const;
export type ChipFilter = (typeof CHIP_FILTERS)[number];
