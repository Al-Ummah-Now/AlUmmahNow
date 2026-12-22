/**
 * Retention purges with a record (Platform settings → Retention, "Purge now"; shared-types retention-purge.ts).
 * The schedule (restorable hourly, errors daily) and a super admin's "Purge now" make the same run, a row in
 * REPORTS_DB retention_purge_runs (migration 0065), which the card polls while it is open:
 *
 *   start    INSERT queued; the unique index on open runs makes a second start return the open one
 *   advance  claim the run atomically, only when nobody else is running it: queued, gone quiet for STALE_MS,
 *            or waiting on the videos job (claimable). Every later save is fenced on the updated_at this
 *            advancer wrote last: a save that finds another value means the run was taken over, and this
 *            advancer stops. Steps run in order from steps_done, saving after each: step N of M with counts. A
 *            step that throws is recorded with its reason and the run goes on; the run ends failed when any
 *            step failed. Each step is idempotent (it deletes what is due now), so running one again is safe.
 *   content  the videos side runs as an api-videos admin job ('retention.purge-deleted', retried with backoff,
 *            on the Jobs page, id from the run id): the step starts it, then later advances read the job until
 *            it is done. A job that has not moved (or could not be read) for RETENTION_PURGE_JOB_STUCK_MS fails
 *            the step; a transient error reading it (5xx, 429, network) is waiting, not failure
 *   resume   a run left open (a Worker stopped mid-run, or waiting on the job) is advanced again by the
 *            5-minute cron once it has not moved for STALE_MS, and by the card's polling while it waits on the job
 */
import { DEFAULT_TENANT_ID } from '@al-ummah/tenancy';
import { tenantIdOf } from '@al-ummah/tenancy/worker';
import {
  contentStepResult,
  isOpenPurgeStatus,
  loadRetention,
  RETENTION_PURGE_JOB_STUCK_MS,
  RETENTION_PURGE_STEPS,
  RETENTION_PURGES,
  type RetentionPurgeFailure,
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
import { purgeErrorBundles, purgeErrorEvents, purgeOldSourceMaps, PURGE_GROUPS_PER_STEP, type ErrorRetentionEnv } from './errors-retention';
import { logger } from './logger';
import { loadTenantRetention } from './tenant-retention';
import { advanceRevokedSites } from './sites/lifecycle';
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
/** The insert lost to the unique index on open runs (or a primary key clash): a race, not a fault. */
const isUniqueConflict = (error: unknown) => /UNIQUE constraint failed|SQLITE_CONSTRAINT/i.test(error instanceof Error ? error.message : String(error));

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
  let id: string | null = null;
  let lastError: unknown = null;
  // Two tries: a start that loses the race to another (the unique index on open runs) returns that run; one that
  // lost to a run that already finished tries once more
  for (let attempt = 0; attempt < 2 && !id; attempt += 1) {
    const candidate = crypto.randomUUID();
    try {
      await db
        .prepare(`INSERT INTO retention_purge_runs (id, purge, trigger, status, steps_done, steps_total, step, steps, error, actor_id, created_at, started_at, updated_at, finished_at)
                  VALUES (?, ?, ?, 'queued', 0, ?, NULL, '{}', NULL, ?, ?, NULL, ?, NULL)`)
        .bind(candidate, purge, trigger, RETENTION_PURGE_STEPS[purge].length, actorId, at, at)
        .run();
      id = candidate;
    } catch (error) {
      // Anything but a lost race (the database is down, a bad statement) is a real error
      if (!isUniqueConflict(error)) throw error;
      lastError = error;
      const raced = await openRun(db, purge);
      if (raced) return { run: raced, existing: true };
    }
  }
  if (!id) {
    // Lost the race twice: the run that won is the answer when it is still open or started after this start;
    // an older finished run is not, so that is an error
    const latest = (await latestPurgeRuns(db))[purge];
    if (latest && (isOpenPurgeStatus(latest.status) || latest.createdAt >= at)) {
      logger.warn('[RetentionPurge] Start raced twice; returning the run that won', { purge, error: errorText(lastError) });
      return { run: latest, existing: true };
    }
    throw lastError;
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

/** Open runs waiting on the videos job are read again when the card polls (at most every POLL_ADVANCE_MS). */
export const POLL_ADVANCE_MS = 3_000;

/** Waiting on the videos job: nothing runs the run between two reads of the job. */
const waitingOnJob = (run: RetentionPurgeRun): boolean => run.status === 'running' && run.step === 'content' && !!run.steps.content?.jobId;

/**
 * Waiting on the videos job and free to read it: quiet for POLL_ADVANCE_MS and nobody reading it right now
 * (steps.content.checking marks a read in flight; a read that never came back is taken after STALE_MS).
 */
export function waitsOnJob(run: RetentionPurgeRun | null, now = Date.now()): boolean {
  if (!run || !waitingOnJob(run)) return false;
  const idle = now - Date.parse(run.updatedAt);
  // A read in flight is left alone; one that never came back (its advancer stopped) is taken once stale, so the
  // open card recovers it without waiting for the 5-minute cron
  return run.steps.content?.checking ? idle >= STALE_MS : idle >= POLL_ADVANCE_MS;
}

/**
 * May an advancer take this run now: queued, gone quiet for STALE_MS (its Worker stopped), or waiting on the
 * videos job. A run another advancer is working through (running, moved recently) is left to it.
 */
export function claimable(run: RetentionPurgeRun | null, now = Date.now()): boolean {
  if (!run || !isOpenPurgeStatus(run.status)) return false;
  if (run.status === 'queued') return true;
  return now - Date.parse(run.updatedAt) >= STALE_MS || waitsOnJob(run, now);
}

/** Saves the run when its updated_at is still `fence` (the value this advancer wrote last). False: taken over. */
async function save(db: D1Database, run: RetentionPurgeRun, fence: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE retention_purge_runs SET status = ?, steps_done = ?, step = ?, steps = ?, error = ?, started_at = ?, updated_at = ?, finished_at = ?
       WHERE id = ? AND updated_at = ?`,
    )
    .bind(run.status, run.stepsDone, run.step, JSON.stringify(run.steps), run.error, run.startedAt, run.updatedAt, run.finishedAt, run.id, fence)
    .run();
  return ((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
}

/**
 * Takes the run in one statement: only when it is still as read (updated_at) and still claimable (queued,
 * quiet for STALE_MS, or waiting on the videos job with no read in flight), so an advancer never takes a run
 * another one is running. Taking a waiting run marks its read in flight (steps.content.checking).
 */
async function claim(db: D1Database, read: RetentionPurgeRun, run: RetentionPurgeRun, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE retention_purge_runs SET status = 'running', step = ?, steps = ?, started_at = ?, updated_at = ?
       WHERE id = ? AND updated_at = ? AND status IN ('queued', 'running')
         AND (status = 'queued' OR updated_at <= ?
              OR (step = 'content' AND json_extract(steps, '$.content.jobId') IS NOT NULL
                  AND json_extract(steps, '$.content.checking') IS NULL AND updated_at <= ?))`,
    )
    .bind(run.step, JSON.stringify(run.steps), run.startedAt, run.updatedAt, read.id, read.updatedAt, new Date(now - STALE_MS).toISOString(), new Date(now - POLL_ADVANCE_MS).toISOString())
    .run();
  return ((result as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
}

/** A clock that moves on even when two saves land in the same millisecond (the claim compares updated_at). */
function stamp(previous: string, now: Date): string {
  const at = now.toISOString();
  return at > previous ? at : new Date(Date.parse(previous) + 1).toISOString();
}

type StepOutcome = RetentionPurgeStepResult & { waiting?: boolean };

const failure = (code: RetentionPurgeFailure, error: string, base: Partial<RetentionPurgeStepResult> = {}): StepOutcome => ({ purged: 0, failed: 0, ...base, code, error });

/** A read of the job that may work next time: the service is busy or down for a moment. */
const transient = (error: unknown): boolean => !(error instanceof VideosError) || error.status >= 500 || error.status === 429;

/** `readAt`: the run's updated_at as read, before this advancer's claim moved it (the job's last sighting by default). */
async function runStep(env: RetentionPurgeEnv, run: RetentionPurgeRun, step: RetentionPurgeStep, now: Date, readAt: string): Promise<StepOutcome> {
  const trashKind = TRASH_STEPS[step];
  if (trashKind) {
    const errors: Partial<Record<TrashKind, string>> = {};
    const result = await runTrashCleanup(env, now, undefined, undefined, { only: trashKind, errors });
    const counts = result[trashKind];
    const error = errors[trashKind];
    return { purged: counts.purged, failed: counts.failed, ...(error ? { code: 'step_error' as const, error } : {}) };
  }
  switch (step) {
    case 'status': {
      // The status page is the platform's: one brand's restore window never empties it
      if (tenantIdOf(env) !== DEFAULT_TENANT_ID) return { purged: 0, failed: 0 };
      if (!env.STATUS_DB) return failure('status_unavailable', 'The status page database is not connected here');
      const db = env.STATUS_DB;
      const { incidents, webhooks } = statusRestorePurgeSql(softDeleteDueRanges(now.getTime()));
      const results = await db.batch([...incidents, ...webhooks].map((s) => db.prepare(s.sql).bind(...s.binds)));
      const changes = (i: number) => (results[i] as { meta?: { changes?: number } }).meta?.changes ?? 0;
      // The incidents' and webhooks' own rows (their updates and deliveries go with them)
      return { purged: changes(1) + changes(3), failed: 0 };
    }
    case 'sites': {
      const { error, ...counts } = await advanceRevokedSites(env as never, now);
      return { ...counts, ...(error ? { code: 'not_deleted' as const, error } : {}) };
    }
    case 'content': {
      const jobId = run.steps.content?.jobId;
      if (!jobId) {
        // The job's id comes from the run's: a start repeated after a lost save finds the same job
        const { job } = await callVideos<{ job: AdminJob; existing: boolean }>(env, '/retention/purge', {
          method: 'POST',
          actorId: run.actorId ?? SCHEDULE_ACTOR,
          json: { runId: run.id },
        });
        return { purged: 0, failed: 0, jobId: job.id, jobSeenAt: job.updatedAt, waiting: true };
      }
      const seenAt = run.steps.content?.jobSeenAt ?? readAt;
      const stuck = (since: string) => now.getTime() - Date.parse(since) > RETENTION_PURGE_JOB_STUCK_MS;
      // A stuck job is cancelled (best effort), so it never runs on beside the next run's job; only when it has not
      // moved for the stuck window (api-videos checks), so a job a Retry or a late delivery revived is left alone
      const cancelStuck = async () => {
        const ifUpdatedBefore = new Date(now.getTime() - RETENTION_PURGE_JOB_STUCK_MS).toISOString();
        await callVideos(env, `/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', actorId: run.actorId ?? SCHEDULE_ACTOR, json: { ifUpdatedBefore } }).catch((error) =>
          logger.warn('[RetentionPurge] Stuck videos job not cancelled', { runId: run.id, jobId, error: errorText(error) }),
        );
      };
      let job: AdminJob;
      try {
        job = await callVideos<AdminJob>(env, `/jobs/${encodeURIComponent(jobId)}`);
      } catch (error) {
        if (error instanceof VideosError && error.status === 404) return failure('job_gone', 'The videos purge job is gone', { jobId });
        if (!transient(error)) throw error;
        // Busy or down for a moment: still waiting, unless the job has not been seen for the stuck window
        logger.warn('[RetentionPurge] Videos job not read; waiting', { runId: run.id, jobId, error: errorText(error) });
        if (stuck(seenAt)) {
          // Not cancelled: a job we could not read may well be alive (the read failed, not the job)
          return failure('job_stuck', `The videos purge job could not be read since ${seenAt}`, { jobId, jobSeenAt: seenAt });
        }
        return { purged: 0, failed: 0, jobId, jobSeenAt: seenAt, waiting: true };
      }
      if (job.status === 'succeeded') return { ...contentStepResult(job.result), jobId, jobSeenAt: job.updatedAt };
      if (job.status === 'failed') return failure('job_failed', job.lastError ?? 'The videos purge job failed', { jobId, jobSeenAt: job.updatedAt });
      if (job.status === 'cancelled') return failure('job_cancelled', 'The videos purge job was cancelled', { jobId, jobSeenAt: job.updatedAt });
      if (stuck(job.updatedAt)) {
        await cancelStuck();
        return failure('job_stuck', `The videos purge job has not moved since ${job.updatedAt}`, { jobId, jobSeenAt: job.updatedAt });
      }
      return { purged: 0, failed: 0, jobId, jobSeenAt: job.updatedAt, waiting: true };
    }
    case 'bundles':
      return { purged: await purgeErrorBundles(env, now), failed: 0 };
    case 'events': {
      // Events, samples and references, plus the stale groups (at most PURGE_GROUPS_PER_STEP; the rest next run)
      const { events, groups } = await purgeErrorEvents(env, now, PURGE_GROUPS_PER_STEP);
      return { purged: events + groups, failed: 0 };
    }
    case 'source-maps':
      return { purged: await purgeOldSourceMaps(env, now), failed: 0 };
    default:
      return failure('step_error', `Unknown step ${step}`);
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
 * as saved. A run another advancer is running (not claimable) is left to it, and an advancer whose run was taken
 * over (a fenced save found another updated_at) stops at once and returns the run as the other one left it.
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
  if (!read || !claimable(read, clock().getTime())) return read;
  const started = Date.now();
  // Every step uses the windows saved now, not ones this isolate read earlier
  await loadTenantRetention(env, clock().getTime(), true);

  const steps = RETENTION_PURGE_STEPS[read.purge] as readonly RetentionPurgeStep[];
  const run: RetentionPurgeRun = { ...read, status: 'running', startedAt: read.startedAt ?? clock().toISOString(), step: steps[read.stepsDone] ?? null };
  // Reading the videos job: mark the read in flight, so the 3-second poll rule leaves it alone until it comes back
  if (waitingOnJob(read)) run.steps = { ...read.steps, content: { ...read.steps.content!, checking: true } };
  run.updatedAt = stamp(read.updatedAt, clock());
  if (!(await claim(db, read, run, clock().getTime()))) return getPurgeRun(db, id);
  let fence = run.updatedAt;
  /** Saves fenced on what this advancer wrote last; false when another advancer took the run over. */
  const commit = async (): Promise<boolean> => {
    const previous = fence;
    run.updatedAt = stamp(previous, clock());
    // The read in flight is over once anything is saved
    if (run.steps.content?.checking) {
      const { checking: _done, ...content } = run.steps.content;
      run.steps = { ...run.steps, content };
    }
    // A finished run finishes at its last save
    if (!isOpenPurgeStatus(run.status)) run.finishedAt = run.updatedAt;
    if (await save(db, run, previous)) {
      fence = run.updatedAt;
      return true;
    }
    logger.warn('[RetentionPurge] Run taken over by another advancer; stopping', { runId: run.id, purge: run.purge, step: run.step });
    return false;
  };

  while (run.stepsDone < steps.length) {
    const step = steps[run.stepsDone];
    let outcome: StepOutcome;
    try {
      outcome = await runStep(env, run, step, clock(), read.updatedAt);
    } catch (error) {
      logger.error('[RetentionPurge] Step failed', { runId: run.id, purge: run.purge, step, error: errorText(error) });
      const jobId = run.steps[step]?.jobId;
      outcome = failure('step_error', errorText(error), jobId ? { jobId } : {});
    }
    const { waiting, ...result } = outcome;
    // Ran, but some items could not be deleted: a partial failure the UI words as such
    if (!result.code && result.failed > 0) result.code = 'not_deleted';
    run.steps = { ...run.steps, [step]: result };
    if (waiting) {
      // The videos job is at work: the next advance reads it again
      run.step = step;
      return (await commit()) ? run : getPurgeRun(db, id);
    }
    run.stepsDone += 1;
    run.step = steps[run.stepsDone] ?? null;
    if (run.stepsDone < steps.length) {
      if (!(await commit())) return getPurgeRun(db, id);
      if (Date.now() - started > budget) return run;
    }
  }

  run.error = failureOf(run);
  run.status = run.error ? 'failed' : 'succeeded';
  run.step = null;
  if (!(await commit())) return getPurgeRun(db, id);
  const purged = Object.values(run.steps).reduce((n, r) => n + (r?.purged ?? 0), 0);
  if (run.error) logger.error('[RetentionPurge] Run failed', { runId: run.id, purge: run.purge, trigger: run.trigger, error: run.error });
  else logger.info('[RetentionPurge] Run done', { runId: run.id, purge: run.purge, trigger: run.trigger, purged });
  return run;
}

/**
 * The scheduled run of a purge: start it (or find the open one) and advance it, unless another advancer is
 * running it right now (then it is left to that one).
 */
export async function runScheduledPurge(env: RetentionPurgeEnv, purge: RetentionPurge, now = new Date()): Promise<RetentionPurgeRun | null> {
  const db = env.REPORTS_DB as unknown as D1Database;
  const clock = clockFrom(now);
  const { run } = await startPurgeRun(db, purge, 'schedule', null, clock());
  if (!claimable(run, clock().getTime())) return run;
  return advancePurgeRun(env, run.id, { clock });
}

/**
 * One clock for a cron's work: it starts at the `now` the cron was given and moves on with real time, but never
 * runs behind the Worker's clock. A tick delivered late (or run by hand for its hour, scheduledTime at the top of
 * the hour) would otherwise judge runs that moved since as busy and never claim or resume them, and date a new
 * run before the ones it follows.
 */
export function clockFrom(now: Date): () => Date {
  const origin = Date.now();
  return () => new Date(Math.max(now.getTime() + (Date.now() - origin), Date.now()));
}

/** The 5-minute cron: advance every open run that has not moved for STALE_MS (idx_retention_purge_runs_stale). */
export async function resumeStalePurgeRuns(env: RetentionPurgeEnv, now = new Date()): Promise<number> {
  const db = env.REPORTS_DB as unknown as D1Database;
  const clock = clockFrom(now);
  const { results } = await db
    .prepare("SELECT id FROM retention_purge_runs WHERE status IN ('queued', 'running') AND updated_at < ? LIMIT 10")
    .bind(new Date(clock().getTime() - STALE_MS).toISOString())
    .all<{ id: string }>();
  for (const { id } of results ?? []) await advancePurgeRun(env, id, { clock });
  return (results ?? []).length;
}
