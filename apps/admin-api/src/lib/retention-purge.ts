/**
 * Retention purges with a record (Platform settings → Retention, "Purge now"; shared-types retention-purge.ts).
 * The schedule (restorable hourly, errors daily) and a super admin's "Purge now" make the same run, a row in
 * REPORTS_DB retention_purge_runs (migration 0065), which the card polls while it is open:
 *
 *   start    INSERT queued; the unique index on open runs makes a second start return the open one
 *   advance  claim the run (compare-and-set on updated_at, so two advancers never run the same step), then run
 *            its steps in order from steps_done, saving after each: step N of M with counts. A step that throws
 *            is recorded with its reason and the run goes on; the run ends failed when any step failed.
 *            Each step is idempotent (it deletes what is due now), so running one again is safe.
 *   content  the videos side runs as an api-videos admin job ('retention.purge-deleted', retried with
 *            backoff, on the Jobs page): the step starts it, then later advances read the job until it is done
 *   resume   a run left open (a Worker stopped mid-run, or waiting on the job) is advanced again by the
 *            5-minute cron once it has not moved for STALE_MS, and by the card's polling while it waits on the job
 */
import {
  contentStepResult,
  isOpenPurgeStatus,
  loadRetention,
  RETENTION_PURGE_STEPS,
  RETENTION_PURGES,
  softDeleteDueRanges,
  statusRestorePurgeSql,
  type AdminJob,
  type RetentionBucket,
  type RetentionPurge,
  type RetentionPurgeRun,
  type RetentionPurgeStatus,
  type RetentionPurgeStep,
  type RetentionPurgeStepResult,
  type RetentionPurgeTrigger,
  type TrashKind,
} from '@al-ummah/shared-types';
import { callVideos, VideosError } from './content/videosClient';
import { purgeErrorBundles, purgeErrorEvents, purgeOldSourceMaps, type ErrorRetentionEnv } from './errors-retention';
import { logger } from './logger';
import { runTrashCleanup, type TrashEnv } from './trash';
import type { D1Database } from './types';

export type RetentionPurgeEnv = TrashEnv &
  ErrorRetentionEnv & {
    STATUS_DB?: D1Database;
    global_settings?: RetentionBucket;
  };

/** An open run that has not moved for this long is advanced again (its Worker stopped, or it waits on the job). */
export const STALE_MS = 2 * 60_000;
/** One advance stops starting new steps after this long; the next advance goes on (a waitUntil lasts about 30 s). */
export const ADVANCE_BUDGET_MS = 20_000;
/** Finished runs kept per purge (the card shows the latest; older ones go when a new run starts). */
export const KEEP_FINISHED_DAYS = 30;
/** The actor id of scheduled runs, for the videos-side job. */
export const SCHEDULE_ACTOR = 'retention-purge-schedule';

const TRASH_STEPS: Partial<Record<RetentionPurgeStep, TrashKind>> = {
  'contact-messages': 'contact-message',
  themes: 'theme',
  'creator-tiers': 'creator-tier',
  invites: 'invite',
};

interface RunRow {
  id: string;
  purge: string;
  trigger: string;
  status: string;
  steps_done: number;
  steps_total: number;
  step: string | null;
  steps: string;
  error: string | null;
  actor_id: string | null;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

const COLUMNS = 'id, purge, trigger, status, steps_done, steps_total, step, steps, error, actor_id, created_at, started_at, updated_at, finished_at';

function parseSteps(raw: string): RetentionPurgeRun['steps'] {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export function toRun(row: RunRow): RetentionPurgeRun {
  return {
    id: row.id,
    purge: row.purge as RetentionPurge,
    trigger: row.trigger as RetentionPurgeTrigger,
    status: row.status as RetentionPurgeStatus,
    stepsDone: Number(row.steps_done),
    stepsTotal: Number(row.steps_total),
    step: (row.step as RetentionPurgeStep | null) ?? null,
    steps: parseSteps(row.steps),
    error: row.error,
    actorId: row.actor_id,
    createdAt: row.created_at,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

export async function getPurgeRun(db: D1Database, id: string): Promise<RetentionPurgeRun | null> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM retention_purge_runs WHERE id = ?`).bind(id).first<RunRow>();
  return row ? toRun(row) : null;
}

async function openRun(db: D1Database, purge: RetentionPurge): Promise<RetentionPurgeRun | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM retention_purge_runs WHERE purge = ? AND status IN ('queued', 'running') LIMIT 1`)
    .bind(purge)
    .first<RunRow>();
  return row ? toRun(row) : null;
}

/** The latest run of each purge (idx_retention_purge_runs_latest), null when it never ran. */
export async function latestPurgeRuns(db: D1Database): Promise<Record<RetentionPurge, RetentionPurgeRun | null>> {
  const out = {} as Record<RetentionPurge, RetentionPurgeRun | null>;
  for (const purge of RETENTION_PURGES) {
    const row = await db
      .prepare(`SELECT ${COLUMNS} FROM retention_purge_runs WHERE purge = ? ORDER BY created_at DESC LIMIT 1`)
      .bind(purge)
      .first<RunRow>();
    out[purge] = row ? toRun(row) : null;
  }
  return out;
}

/**
 * Starts a run of `purge`, or returns the one already queued or running (existing: true). A new run drops
 * finished runs of the same purge older than KEEP_FINISHED_DAYS.
 */
export async function startPurgeRun(
  db: D1Database,
  purge: RetentionPurge,
  trigger: RetentionPurgeTrigger,
  actorId: string | null,
  now = new Date(),
): Promise<{ run: RetentionPurgeRun; existing: boolean }> {
  const open = await openRun(db, purge);
  if (open) return { run: open, existing: true };
  const at = now.toISOString();
  const id = crypto.randomUUID();
  try {
    await db
      .prepare(`INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, step, steps, error, actor_id, created_at, started_at, updated_at, finished_at)
                VALUES (?, ?, ?, 'queued', 0, ?, NULL, '{}', NULL, ?, ?, NULL, ?, NULL)`)
      .bind(id, purge, trigger, RETENTION_PURGE_STEPS[purge].length, actorId, at, at)
      .run();
  } catch (error) {
    // Another start won the race (the unique index on open runs): that one is the run
    const raced = await openRun(db, purge);
    if (raced) return { run: raced, existing: true };
    throw error;
  }
  await db
    .prepare("DELETE FROM retention_purge_runs WHERE purge = ? AND created_at < ? AND status IN ('succeeded', 'failed')")
    .bind(purge, new Date(now.getTime() - KEEP_FINISHED_DAYS * 86400_000).toISOString())
    .run()
    .catch((error) => logger.warn('[RetentionPurge] Old runs not dropped', { purge, error: errorText(error) }));
  const run = await getPurgeRun(db, id);
  if (!run) throw new Error('The purge run was not saved');
  return { run, existing: false };
}

async function save(db: D1Database, run: RetentionPurgeRun, expectUpdatedAt?: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE retention_purge_runs SET status = ?, steps_done = ?, step = ?, steps = ?, error = ?, started_at = ?, updated_at = ?, finished_at = ?
       WHERE id = ?${expectUpdatedAt ? ' AND updated_at = ?' : ''}`,
    )
    .bind(run.status, run.stepsDone, run.step, JSON.stringify(run.steps), run.error, run.startedAt, run.updatedAt, run.finishedAt, run.id, ...(expectUpdatedAt ? [expectUpdatedAt] : []))
    .run();
  return ((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
}

/** A clock that moves on even when two saves land in the same millisecond (the claim compares updated_at). */
function stamp(previous: string, now: Date): string {
  const at = now.toISOString();
  return at > previous ? at : new Date(Date.parse(previous) + 1).toISOString();
}

type StepOutcome = RetentionPurgeStepResult & { waiting?: boolean };

async function runStep(env: RetentionPurgeEnv, run: RetentionPurgeRun, step: RetentionPurgeStep, now: Date): Promise<StepOutcome> {
  const trashKind = TRASH_STEPS[step];
  if (trashKind) {
    const errors: Partial<Record<TrashKind, string>> = {};
    const result = await runTrashCleanup(env, now, undefined, undefined, { only: trashKind, errors });
    const counts = result[trashKind];
    return { purged: counts.purged, failed: counts.failed, ...(errors[trashKind] ? { error: errors[trashKind] } : {}) };
  }
  switch (step) {
    case 'status': {
      if (!env.STATUS_DB) return { purged: 0, failed: 0, error: 'The status page database is not connected here' };
      const db = env.STATUS_DB;
      const { incidents, webhooks } = statusRestorePurgeSql(softDeleteDueRanges(now.getTime()));
      const results = await db.batch([...incidents, ...webhooks].map((s) => db.prepare(s.sql).bind(...s.binds)));
      const changes = (i: number) => (results[i] as { meta?: { changes?: number } }).meta?.changes ?? 0;
      // The incidents' and webhooks' own rows (their updates and deliveries go with them)
      return { purged: changes(1) + changes(3), failed: 0 };
    }
    case 'content': {
      const jobId = run.steps.content?.jobId;
      if (!jobId) {
        const { job } = await callVideos<{ job: AdminJob; existing: boolean }>(env, '/retention/purge', { method: 'POST', actorId: run.actorId ?? SCHEDULE_ACTOR });
        return { purged: 0, failed: 0, jobId: job.id, waiting: true };
      }
      let job: AdminJob;
      try {
        job = await callVideos<AdminJob>(env, `/jobs/${encodeURIComponent(jobId)}`);
      } catch (error) {
        if (error instanceof VideosError && error.status === 404) return { purged: 0, failed: 0, jobId, error: 'The videos purge job is gone' };
        throw error;
      }
      if (job.status === 'succeeded') return { ...contentStepResult(job.result), jobId };
      if (job.status === 'failed') return { purged: 0, failed: 0, jobId, error: job.lastError ?? 'The videos purge job failed' };
      if (job.status === 'cancelled') return { purged: 0, failed: 0, jobId, error: 'The videos purge job was cancelled' };
      return { purged: 0, failed: 0, jobId, waiting: true };
    }
    case 'bundles':
      return { purged: await purgeErrorBundles(env, now), failed: 0 };
    case 'events':
      return { purged: (await purgeErrorEvents(env, now)).events, failed: 0 };
    case 'source-maps':
      return { purged: await purgeOldSourceMaps(env, now), failed: 0 };
    default:
      return { purged: 0, failed: 0, error: `Unknown step ${step}` };
  }
}

/** Why the run failed, from its steps: "themes: …; content: …". */
function failureOf(run: RetentionPurgeRun): string | null {
  const reasons = RETENTION_PURGE_STEPS[run.purge]
    .map((step) => {
      const r = run.steps[step as RetentionPurgeStep];
      if (!r) return null;
      if (r.error) return `${step}: ${r.error}`;
      if (r.failed > 0) return `${step}: ${r.failed} not deleted`;
      return null;
    })
    .filter(Boolean);
  return reasons.length ? reasons.join('; ').slice(0, 1000) : null;
}

/**
 * Runs the run's next steps until it is done, waits on the videos job, or the budget is spent. Returns the run
 * as saved. A run another advancer holds (claimed since it was read) is left to it.
 */
export async function advancePurgeRun(
  env: RetentionPurgeEnv,
  id: string,
  opts: { budgetMs?: number; clock?: () => Date } = {},
): Promise<RetentionPurgeRun | null> {
  const clock = opts.clock ?? (() => new Date());
  const budget = opts.budgetMs ?? ADVANCE_BUDGET_MS;
  const db = env.REPORTS_DB as unknown as D1Database;
  const read = await getPurgeRun(db, id);
  if (!read || !isOpenPurgeStatus(read.status)) return read;
  const started = Date.now();
  // Every step uses the windows saved now, not ones this isolate read earlier
  await loadRetention(env.global_settings, clock().getTime(), true);

  const steps = RETENTION_PURGE_STEPS[read.purge] as readonly RetentionPurgeStep[];
  const run: RetentionPurgeRun = { ...read, status: 'running', startedAt: read.startedAt ?? clock().toISOString(), step: steps[read.stepsDone] ?? null };
  run.updatedAt = stamp(read.updatedAt, clock());
  if (!(await save(db, run, read.updatedAt))) return getPurgeRun(db, id);

  while (run.stepsDone < steps.length) {
    const step = steps[run.stepsDone];
    let outcome: StepOutcome;
    try {
      outcome = await runStep(env, run, step, clock());
    } catch (error) {
      logger.error('[RetentionPurge] Step failed', { runId: run.id, purge: run.purge, step, error: errorText(error) });
      outcome = { purged: 0, failed: 0, ...(run.steps[step]?.jobId ? { jobId: run.steps[step]?.jobId } : {}), error: errorText(error) };
    }
    const { waiting, ...result } = outcome;
    run.steps = { ...run.steps, [step]: result };
    if (waiting) {
      // The videos job is at work: the next advance reads it again
      run.step = step;
      run.updatedAt = stamp(run.updatedAt, clock());
      await save(db, run);
      return run;
    }
    run.stepsDone += 1;
    run.step = steps[run.stepsDone] ?? null;
    run.updatedAt = stamp(run.updatedAt, clock());
    if (run.stepsDone < steps.length) {
      await save(db, run);
      if (Date.now() - started > budget) return run;
    }
  }

  run.error = failureOf(run);
  run.status = run.error ? 'failed' : 'succeeded';
  run.step = null;
  run.finishedAt = run.updatedAt;
  await save(db, run);
  const purged = Object.values(run.steps).reduce((n, r) => n + (r?.purged ?? 0), 0);
  if (run.error) logger.error('[RetentionPurge] Run failed', { runId: run.id, purge: run.purge, trigger: run.trigger, error: run.error });
  else logger.info('[RetentionPurge] Run done', { runId: run.id, purge: run.purge, trigger: run.trigger, purged });
  return run;
}

/** The scheduled run of a purge: start it (or find the open one) and advance it. */
export async function runScheduledPurge(env: RetentionPurgeEnv, purge: RetentionPurge, now = new Date()): Promise<RetentionPurgeRun | null> {
  const db = env.REPORTS_DB as unknown as D1Database;
  const { run } = await startPurgeRun(db, purge, 'schedule', null, now);
  return advancePurgeRun(env, run.id);
}

/** The 5-minute cron: advance every open run that has not moved for STALE_MS (idx_retention_purge_runs_stale). */
export async function resumeStalePurgeRuns(env: RetentionPurgeEnv, now = new Date()): Promise<number> {
  const db = env.REPORTS_DB as unknown as D1Database;
  const { results } = await db
    .prepare("SELECT id FROM retention_purge_runs WHERE status IN ('queued', 'running') AND updated_at < ? LIMIT 10")
    .bind(new Date(now.getTime() - STALE_MS).toISOString())
    .all<{ id: string }>();
  for (const { id } of results ?? []) await advancePurgeRun(env, id);
  return (results ?? []).length;
}

/** Open runs waiting on the videos job are read again when the card polls (at most every POLL_ADVANCE_MS). */
export const POLL_ADVANCE_MS = 3_000;
export function waitsOnJob(run: RetentionPurgeRun | null, now = Date.now()): boolean {
  return !!run && run.status === 'running' && run.step === 'content' && !!run.steps.content?.jobId && now - Date.parse(run.updatedAt) >= POLL_ADVANCE_MS;
}

