/**
 * Platform settings → Retention → Purge now: what the card shows of each purge's latest run (shared-types
 * retention-purge.ts). Pure, so the tests read it without the page's API client.
 */
import {
  isOpenPurgeStatus,
  RETENTION_PURGE_JOB,
  RETENTION_PURGE_JOB_TARGET,
  RETENTION_PURGE_STEPS,
  type RetentionPurge,
  type RetentionPurgeFailure,
  type RetentionPurgeRun,
  type RetentionPurgeStatus,
  type RetentionPurgeStep,
  type RetentionPurgeStepResult,
  type RetentionPurgesView,
} from '@al-ummah/shared-types';
import type { ChipTone } from '@/components/content/parts';
import type { MessageKey } from '@/i18n/translate';

/** The Jobs page filtered to the videos side's purge jobs (the run waits on the newest). */
export const PURGE_JOB_HREF = `/operations/jobs?${new URLSearchParams({
  status: 'all',
  kind: RETENTION_PURGE_JOB,
  targetKind: RETENTION_PURGE_JOB_TARGET.kind,
  targetId: RETENTION_PURGE_JOB_TARGET.id,
}).toString()}`;

/** How often the card reads the runs again while one is open. */
export const PURGE_POLL_MS = 2_000;

export const PURGE_TITLE: Record<RetentionPurge, MessageKey> = {
  restorable: 'platformSettings.retentionPurge.restorableTitle',
  errors: 'platformSettings.retentionPurge.errorsTitle',
};
export const PURGE_SCHEDULE: Record<RetentionPurge, MessageKey> = {
  restorable: 'platformSettings.retentionPurge.restorableSchedule',
  errors: 'platformSettings.retentionPurge.errorsSchedule',
};
export const STATUS_LABEL: Record<RetentionPurgeStatus, MessageKey> = {
  queued: 'platformSettings.retentionPurge.status.queued',
  running: 'platformSettings.retentionPurge.status.running',
  succeeded: 'platformSettings.retentionPurge.status.succeeded',
  failed: 'platformSettings.retentionPurge.status.failed',
};
export const STATUS_TONE: Record<RetentionPurgeStatus, ChipTone> = { queued: 'info', running: 'warn', succeeded: 'good', failed: 'bad' };

export const STEP_LABEL: Record<RetentionPurgeStep, MessageKey> = {
  'contact-messages': 'platformSettings.retentionPurge.steps.contactMessages',
  themes: 'platformSettings.retentionPurge.steps.themes',
  'creator-tiers': 'platformSettings.retentionPurge.steps.creatorTiers',
  invites: 'platformSettings.retentionPurge.steps.invites',
  status: 'platformSettings.retentionPurge.steps.status',
  sites: 'platformSettings.retentionPurge.steps.sites',
  content: 'platformSettings.retentionPurge.steps.content',
  bundles: 'platformSettings.retentionPurge.steps.bundles',
  events: 'platformSettings.retentionPurge.steps.events',
  'source-maps': 'platformSettings.retentionPurge.steps.sourceMaps',
};

/** Why a step failed, in the reader's language (shared-types RETENTION_PURGE_FAILURES). */
export const REASON_LABEL: Record<RetentionPurgeFailure, MessageKey> = {
  step_error: 'platformSettings.retentionPurge.reasons.stepError',
  status_unavailable: 'platformSettings.retentionPurge.reasons.statusUnavailable',
  job_failed: 'platformSettings.retentionPurge.reasons.jobFailed',
  job_gone: 'platformSettings.retentionPurge.reasons.jobGone',
  job_cancelled: 'platformSettings.retentionPurge.reasons.jobCancelled',
  job_stuck: 'platformSettings.retentionPurge.reasons.jobStuck',
  not_deleted: 'platformSettings.retentionPurge.reasons.notDeleted',
};

/** A step's failure code; a step with an error but no code (an older run) is a plain step error. */
export function failureOf(result: RetentionPurgeStepResult): RetentionPurgeFailure | null {
  if (result.code) return result.code;
  if (result.error) return 'step_error';
  return result.failed > 0 ? 'not_deleted' : null;
}

export const isOpen = (run: RetentionPurgeRun | null | undefined): boolean => !!run && isOpenPurgeStatus(run.status);
export const anyOpen = (view: RetentionPurgesView | null): boolean => !!view && Object.values(view.runs).some(isOpen);

/** The bar: steps done of the run's steps, and the step at work now (null once finished). */
export function progressOf(run: RetentionPurgeRun): { value: number; max: number; current: RetentionPurgeStep | null } {
  return { value: Math.min(run.stepsDone, run.stepsTotal), max: run.stepsTotal, current: isOpen(run) ? run.step : null };
}

/** The steps that have a result, in the order they run (the content step while its job works has a jobId only). */
export function stepResults(run: RetentionPurgeRun): { step: RetentionPurgeStep; result: RetentionPurgeStepResult; done: boolean }[] {
  const order = RETENTION_PURGE_STEPS[run.purge] as readonly RetentionPurgeStep[];
  return order.flatMap((step, i) => {
    const result = run.steps[step];
    return result ? [{ step, result, done: i < run.stepsDone }] : [];
  });
}

/** The videos job the run is waiting on, when it is. */
export function waitingJobId(run: RetentionPurgeRun): string | null {
  return isOpen(run) && run.step === 'content' ? (run.steps.content?.jobId ?? null) : null;
}

/** The view with one run replaced (a start's answer, before the next read). */
/**
 * The view with `run` in its purge's place. With no view yet (the first read failed), `canRun` comes from the
 * session (`mayRun`), so a started run never hides the super admin's buttons.
 */
export function withRun(view: RetentionPurgesView | null, run: RetentionPurgeRun, mayRun = false): RetentionPurgesView {
  const runs = { restorable: null, errors: null, ...(view?.runs ?? {}) } as RetentionPurgesView['runs'];
  return { canRun: view?.canRun ?? mayRun, runs: { ...runs, [run.purge]: run } };
}

/**
 * A server action that navigates instead of answering (Next's redirect(): the staff passkey step-up, a fresh
 * sign-in). Not an error: the browser is leaving for the passkey page.
 */
export function isNavigation(error: unknown): boolean {
  const digest = error && typeof error === 'object' ? (error as { digest?: unknown }).digest : undefined;
  return typeof digest === 'string' && digest.split(';')[0] === 'NEXT_REDIRECT';
}
