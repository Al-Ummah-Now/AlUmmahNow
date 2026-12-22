/**
 * Retention purges (Platform settings → Retention, "Purge now"): the scheduled deletes of what is past its
 * window, run step by step with a record admins watch (admin-api lib/retention-purge.ts, REPORTS_DB
 * retention_purge_runs, migration 0065). The schedule and a super admin's "Purge now" make the same run:
 *
 *   restorable  hourly: soft deletes past the restore window. Contact messages, themes, creator tiers and
 *               revoked invites (admin-api lib/trash.ts), status incidents and webhooks (STATUS_DB), scholar
 *               sites revoked 90 days ago (hosts released, then the trash; lib/sites/lifecycle.ts), then
 *               the videos side (api-videos admin job 'retention.purge-deleted': admin and creator deletes,
 *               Islamic seasons)
 *   errors      daily: Errors page data past the error window. Diagnostic bundles, then events, samples,
 *               references and hourly counts, then source maps past their fixed 90 days
 *
 * One open run per purge: starting one while another is queued or running returns that one.
 */
import { dueRangesSql, type DueRange } from './retention';

export const RETENTION_PURGES = ['restorable', 'errors'] as const;
export type RetentionPurge = (typeof RETENTION_PURGES)[number];
export const isRetentionPurge = (value: unknown): value is RetentionPurge => (RETENTION_PURGES as readonly unknown[]).includes(value);

/** The steps of each purge, in the order they run. */
export const RETENTION_PURGE_STEPS = {
  restorable: ['contact-messages', 'themes', 'creator-tiers', 'invites', 'status', 'sites', 'content'],
  errors: ['bundles', 'events', 'source-maps'],
} as const satisfies Record<RetentionPurge, readonly string[]>;
export type RetentionPurgeStep = (typeof RETENTION_PURGE_STEPS)[RetentionPurge][number];

export const RETENTION_PURGE_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type RetentionPurgeStatus = (typeof RETENTION_PURGE_STATUSES)[number];
export const isOpenPurgeStatus = (status: string): boolean => status === 'queued' || status === 'running';

export type RetentionPurgeTrigger = 'schedule' | 'manual';

/**
 * Why a step failed, as a code the admin UI words in the reader's language (the raw text stays in `error`,
 * shown only to roles with ops:read):
 *   step_error          the step threw (a database, storage or service error)
 *   status_unavailable  the status page database is not connected to admin-api
 *   job_failed          the videos purge job failed after its retries
 *   job_gone            the videos purge job no longer exists
 *   job_cancelled       an admin cancelled the videos purge job
 *   job_stuck           the videos purge job has not moved for RETENTION_PURGE_JOB_STUCK_MS
 *   not_deleted         the step ran but some items could not be deleted
 */
export const RETENTION_PURGE_FAILURES = ['step_error', 'status_unavailable', 'job_failed', 'job_gone', 'job_cancelled', 'job_stuck', 'not_deleted'] as const;
export type RetentionPurgeFailure = (typeof RETENTION_PURGE_FAILURES)[number];

/** The content step fails when the videos job has not moved (or could not be read) for this long. */
export const RETENTION_PURGE_JOB_STUCK_MS = 45 * 60_000;

/** What one step did: rows or files deleted, items it could not delete, and why it failed. */
export interface RetentionPurgeStepResult {
  purged: number;
  failed: number;
  /** Why the step failed, for the UI (set with `error`) */
  code?: RetentionPurgeFailure;
  /** The step itself failed (the run goes on with the next step and ends failed); raw text, ops:read only */
  error?: string;
  /** content: the api-videos admin job doing the work, while the run waits for it (ops:read only) */
  jobId?: string;
  /** content: when the job was last seen moving (its updatedAt), for the stuck-job timeout */
  jobSeenAt?: string;
  /** content: an advancer is reading the job right now (set by its claim, cleared by its next save) */
  checking?: boolean;
}

export interface RetentionPurgeRun {
  id: string;
  purge: RetentionPurge;
  trigger: RetentionPurgeTrigger;
  status: RetentionPurgeStatus;
  /** Steps finished (done or failed), of stepsTotal */
  stepsDone: number;
  stepsTotal: number;
  /** The step running now; null before the first and once finished */
  step: RetentionPurgeStep | null;
  steps: Partial<Record<RetentionPurgeStep, RetentionPurgeStepResult>>;
  /** Why the run failed: the failed steps' reasons */
  error: string | null;
  /** Who pressed "Purge now"; null for the schedule */
  actorId: string | null;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
}

/** GET /api/retention/purges: the latest run of each purge, and whether the reader may start one. */
export interface RetentionPurgesView {
  canRun: boolean;
  runs: Record<RetentionPurge, RetentionPurgeRun | null>;
}

/** The site_settings_log key of a "Purge now" (the audit log names it). */
export const RETENTION_PURGE_AUDIT_KEY = 'platform:retention-purge';

/** api-videos admin job that purges the videos side's soft deletes (the restorable purge's content step). */
export const RETENTION_PURGE_JOB = 'retention.purge-deleted' as const;
/** Its target: one per site, so a second start finds the open one. The job id is RETENTION_PURGE_JOB_ID(runId). */
export const RETENTION_PURGE_JOB_TARGET = { kind: 'video', id: 'retention-purge' } as const;
/** The videos job of one purge run: two starts for the same run make one job (createJob ON CONFLICT DO NOTHING). */
export const retentionPurgeJobId = (runId: string): string => `retention-purge-${runId}`;
/** A run id the api-videos route accepts (admin-api's crypto.randomUUID()). */
export const isRetentionPurgeRunId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(value);

/**
 * The step's counts out of the content job's result (api-videos runDeletionCleanup + purgeSeasons): what was
 * deleted in this run. Child purge jobs it only started (videos, channels, users) are not counted here: they
 * count as purged in the run that records them done, so nothing is counted twice.
 */
export function contentStepResult(result: Record<string, unknown> | null | undefined): RetentionPurgeStepResult {
  const n = (key: string) => (typeof result?.[key] === 'number' ? (result[key] as number) : 0);
  return { purged: n('purged') + n('seasons'), failed: n('failed') };
}

/** One statement of the status purge (STATUS_DB), as SQL and binds. */
export interface PurgeStatement {
  sql: string;
  binds: string[];
}

/**
 * Status incidents (with their updates) and webhooks (with their deliveries) deleted longer ago than the
 * window each was deleted under. The status Worker's daily prune and admin-api's restorable purge run the
 * same statements. Returns the incidents' and webhooks' statements apart so the caller can count them.
 */
export function statusRestorePurgeSql(due: readonly DueRange[]): { incidents: PurgeStatement[]; webhooks: PurgeStatement[] } {
  const d = dueRangesSql('deleted_at', due);
  return {
    incidents: [
      { sql: `DELETE FROM incident_updates WHERE incident_id IN (SELECT id FROM incidents WHERE deleted_at IS NOT NULL AND ${d.sql})`, binds: d.binds },
      { sql: `DELETE FROM incidents WHERE deleted_at IS NOT NULL AND ${d.sql}`, binds: d.binds },
    ],
    webhooks: [
      { sql: `DELETE FROM deliveries WHERE subscriber_id IN (SELECT id FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL AND ${d.sql})`, binds: d.binds },
      { sql: `DELETE FROM subscribers WHERE kind = 'webhook' AND deleted_at IS NOT NULL AND ${d.sql}`, binds: d.binds },
    ],
  };
}
