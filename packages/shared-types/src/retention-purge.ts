/**
 * Retention purges (Platform settings → Retention, "Purge now"): the scheduled deletes of what is past its
 * window, run step by step with a record admins watch (admin-api lib/retention-purge.ts, REPORTS_DB
 * retention_purge_runs, migration 0065). The schedule and a super admin's "Purge now" make the same run:
 *
 *   restorable  hourly: soft deletes past the restore window. Contact messages, themes, creator tiers and
 *               revoked invites (admin-api lib/trash.ts), status incidents and webhooks (STATUS_DB), then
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
  restorable: ['contact-messages', 'themes', 'creator-tiers', 'invites', 'status', 'content'],
  errors: ['bundles', 'events', 'source-maps'],
} as const satisfies Record<RetentionPurge, readonly string[]>;
export type RetentionPurgeStep = (typeof RETENTION_PURGE_STEPS)[RetentionPurge][number];

export const RETENTION_PURGE_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type RetentionPurgeStatus = (typeof RETENTION_PURGE_STATUSES)[number];
export const isOpenPurgeStatus = (status: string): boolean => status === 'queued' || status === 'running';

export type RetentionPurgeTrigger = 'schedule' | 'manual';

/** What one step did: rows or files deleted, items it could not delete, and why it failed. */
export interface RetentionPurgeStepResult {
  purged: number;
  failed: number;
  /** The step itself failed (the run goes on with the next step and ends failed) */
  error?: string;
  /** content: the api-videos admin job doing the work, while the run waits for it */
  jobId?: string;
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
/** Its target: one per site, so a second start finds the open one. */
export const RETENTION_PURGE_JOB_TARGET = { kind: 'video', id: 'retention-purge' } as const;

/** The step's counts out of the content job's result (api-videos runDeletionCleanup + purgeSeasons). */
export function contentStepResult(result: Record<string, unknown> | null | undefined): RetentionPurgeStepResult {
  const n = (key: string) => (typeof result?.[key] === 'number' ? (result[key] as number) : 0);
  return { purged: n('purged') + n('started') + n('seasons'), failed: n('failed') };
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
