/**
 * The progress of a run someone asked for (cost_job_progress, migration 0009): admin-api writes the
 * row when it queues the job with the row's id (`run`); this module moves it through running (step,
 * done of total), retrying and the outcome, and the Costs page polls it. A job without `run` (the
 * crons) has no row and reports to NO_PROGRESS. Best effort: a progress write never fails a job.
 */
import { costJobKey, type CostJob, type CostJobProgressStatus, type CostJobStep } from '@al-ummah/shared-types';
import { logger } from './logger';

export interface ProgressUpdate {
  step?: CostJobStep;
  done?: number;
  total?: number;
  rangeFrom?: string | null;
  rangeTo?: string | null;
  /** Days tried but still not readable (no token, refused) */
  unread?: number;
}

/** What a running job tells the page. */
export interface JobProgress {
  update(u: ProgressUpdate): Promise<void>;
}

export const NO_PROGRESS: JobProgress = { update: async () => undefined };

/** The job's days as the progress range: the first and the last. */
export function rangeOf(days: string[]): { rangeFrom: string | null; rangeTo: string | null } {
  const sorted = [...days].sort();
  return { rangeFrom: sorted[0] ?? null, rangeTo: sorted[sorted.length - 1] ?? null };
}

export interface RunProgress extends JobProgress {
  start(attempts: number, at: Date): Promise<void>;
  /** The queue retries it after `attempts` failed. */
  retrying(attempts: number, detail: string | undefined): Promise<void>;
  finish(status: Extract<CostJobProgressStatus, 'ok' | 'skipped' | 'failed'>, detail: string | undefined): Promise<void>;
}

async function write(db: D1Database, sql: string, args: unknown[]): Promise<void> {
  try {
    await db.prepare(sql).bind(...args).run();
  } catch (error) {
    logger.debug('[ops] Job progress not recorded', { error: String(error) });
  }
}

const iso = () => new Date().toISOString();

/** The progress row of a run, or null for a scheduled run (no `run` id). */
export function runProgress(db: D1Database, job: CostJob): RunProgress | null {
  const id = job.run;
  if (!id) return null;
  return {
    async start(attempts, at) {
      // An upsert: admin-api's queued row normally exists, but a row it could not write is made here.
      // A retry starts the counts again; a run without days is one step.
      await write(
        db,
        `INSERT INTO cost_job_progress (id, job, day, job_key, origin, status, step, done, total, attempts, queued_at, started_at, updated_at)
         VALUES (?, ?, ?, ?, 'run_now', 'running', 'run', 0, 1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET status = 'running', step = 'run', done = 0, total = 1, unread = 0, attempts = excluded.attempts, detail = NULL,
           started_at = COALESCE(cost_job_progress.started_at, excluded.started_at), finished_at = NULL, updated_at = excluded.updated_at`,
        [id, job.job, job.day ?? null, costJobKey(job), attempts, at.toISOString(), at.toISOString(), at.toISOString()],
      );
    },
    async update(u) {
      const sets: string[] = [];
      const args: unknown[] = [];
      for (const [col, v] of [['step', u.step], ['done', u.done], ['total', u.total], ['range_from', u.rangeFrom], ['range_to', u.rangeTo], ['unread', u.unread]] as const) {
        if (v === undefined) continue;
        sets.push(`${col} = ?`);
        args.push(v);
      }
      if (!sets.length) return;
      await write(db, `UPDATE cost_job_progress SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...args, iso(), id]);
    },
    async retrying(attempts, detail) {
      await write(db, "UPDATE cost_job_progress SET status = 'retrying', attempts = ?, detail = ?, updated_at = ? WHERE id = ?", [attempts, detail ? detail.slice(0, 300) : null, iso(), id]);
    },
    async finish(status, detail) {
      // Done: every step counted (a run that read nothing still says 1 of 1); a failure keeps where it stopped
      const done = status === 'failed' ? 'done' : 'MAX(done, total)';
      const now = iso();
      await write(db, `UPDATE cost_job_progress SET status = ?, done = ${done}, detail = ?, finished_at = ?, updated_at = ? WHERE id = ?`, [status, detail ? detail.slice(0, 300) : null, now, now, id]);
    },
  };
}
