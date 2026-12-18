/**
 * The cost collector's jobs as admin-api queues them and the Costs page shows them (COST-1, owner
 * 2026-12-09: "there should always be manual triggers" and "progress tracking").
 *
 *   admin "Run now" / "Read again now" / a credential saved or tested ─▶ admin-api queues a CostJob
 *   with a run id and writes a cost_job_progress row (queued) ─▶ cost-monitor runs it and updates the
 *   row (running, step, done of total) ─▶ ok, skipped or failed with the reason ─▶ the page polls it.
 *
 * Scheduled runs (the crons) carry no run id and write no progress row.
 */
import type { CostAccessCredential, CostSource } from './cost-ledger';

export const COST_JOB_VERSION = 1;
export const COST_JOB_KINDS = ['hourly', 'daily', 'containers', 'bunny', 'resend', 'account', 'ai', 'plans'] as const;
export type CostJobKind = (typeof COST_JOB_KINDS)[number];

export function isCostJobKind(v: unknown): v is CostJobKind {
  return typeof v === 'string' && (COST_JOB_KINDS as readonly string[]).includes(v);
}

/** The queue message (cost-monitor src/jobs.ts validates it again). */
export interface CostJob {
  v: typeof COST_JOB_VERSION;
  job: CostJobKind;
  /** The time the job was planned for (ISO); hourly/daily windows are relative to it. */
  at: string;
  /** Product jobs: the UTC day to pull. */
  day?: string;
  /** A run someone asked for: the id of its cost_job_progress row. Scheduled runs have none. */
  run?: string;
}

/**
 * The needs-action item of a job, and the key that makes a manual run idempotent: one run per key
 * at a time. The hourly collection is one standing item; day jobs one per day.
 */
export const costJobKey = (j: Pick<CostJob, 'job' | 'day' | 'at'>) => (j.job === 'hourly' ? 'cost-job:hourly' : `cost-job:${j.job}:${j.day ?? j.at.slice(0, 13)}`);

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const yesterdayOf = (d: Date) => dayOf(new Date(d.getTime() - 86_400_000));

/**
 * The day "Run now" pulls for each job: the closed-day pass (yesterday) where the daily cron runs
 * one, which also reads the month's earlier days not final yet; today where the figure is the month
 * so far (Bunny) or not per day (plans). hourly and daily take no day (`at` is now).
 */
export function runNowDay(job: CostJobKind, now: Date): string | undefined {
  switch (job) {
    case 'hourly':
    case 'daily':
      return undefined;
    case 'bunny':
    case 'plans':
      return dayOf(now);
    default:
      return yesterdayOf(now);
  }
}

/** The sources a job writes cost_source_days for (the ledger's No access notices). */
export const COST_JOB_SOURCES: Partial<Record<CostJobKind, CostSource[]>> = {
  hourly: ['cloudflare_ops'],
  containers: ['containers'],
  ai: ['workers_ai'],
  bunny: ['bunny'],
  resend: ['resend'],
};

/**
 * The jobs that read a credential's no-access days again: the closed-day pass of Containers and
 * Workers AI (yesterday), whose finalizeEarlier reads the month's no-access days (MAX_FINALIZE per
 * run; the hourly pass takes the rest). Bunny and Resend have no such pass: Bunny's figure is the
 * month so far (its next reading counts the missing days in today's), and Resend's days before
 * yesterday are not counted again. DeepL's key is a server secret, not a connection.
 */
export function rereadJobsFor(credential: CostAccessCredential, now: Date): { job: CostJobKind; day: string }[] {
  if (credential !== 'cloudflare' && credential !== 'cloudflare_old') return [];
  const day = yesterdayOf(now);
  return [
    { job: 'containers', day },
    { job: 'ai', day },
  ];
}

/** Credentials whose no-access days a job reads again (rereadJobsFor is not empty). */
export const REREAD_CREDENTIALS: readonly CostAccessCredential[] = ['cloudflare', 'cloudflare_old'];

/** The sources whose earlier no-access days the re-read jobs read again (the others are never re-read). */
export const REREAD_SOURCES: readonly CostSource[] = ['containers', 'workers_ai'];

export const COST_JOB_PROGRESS_STATUSES = ['queued', 'running', 'retrying', 'ok', 'skipped', 'failed'] as const;
export type CostJobProgressStatus = (typeof COST_JOB_PROGRESS_STATUSES)[number];

/** Why a run was asked for. */
export const COST_JOB_ORIGINS = ['run_now', 'read_again', 'credential_saved', 'credential_tested'] as const;
export type CostJobOrigin = (typeof COST_JOB_ORIGINS)[number];

/** What a running job is doing: the job's own day, the month's earlier days, or the whole run (no days). */
export type CostJobStep = 'day' | 'earlier' | 'run';

/** One cost_job_progress row as admin-api returns it. */
export interface CostJobProgress {
  id: string;
  job: CostJobKind;
  day: string | null;
  /** The credential a re-read is for; null for "Run now". */
  credential: CostAccessCredential | null;
  origin: CostJobOrigin;
  status: CostJobProgressStatus;
  step: CostJobStep | null;
  /** Days (or items) done of total; total 0 while not known yet. */
  done: number;
  total: number;
  /** The days the run reads, first and last (null for a run without days). */
  rangeFrom: string | null;
  rangeTo: string | null;
  attempts: number;
  /** The reason of a failure or a skip, as the job said it (English, never a key or a body). */
  detail: string | null;
  /** Days the run tried but still could not read (no token, refused): a finished run with some is partial, not done. */
  unread: number;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export const isCostJobActive = (p: Pick<CostJobProgress, 'status'>) => p.status === 'queued' || p.status === 'running' || p.status === 'retrying';

/**
 * A run still queued or running whose row has not moved for this long is taken as lost (a crashed
 * consumer, a message the queue dropped): admin-api lets a new one start and the page stops waiting.
 */
export const COST_JOB_STALE_MS = 30 * 60_000;

/**
 * The detail of an active run a newer one replaced after it went stale (the collector never moved it
 * on). Stored as this text; the page says it in the viewer's language (costs.jobs.reasons.timedOut).
 */
export const COST_JOB_TIMED_OUT = 'timed out waiting for the collector';

/** Active and not stale: what a button waits on and what the page polls for. */
export const isCostJobLive = (p: Pick<CostJobProgress, 'status' | 'updatedAt'>, now: number) => isCostJobActive(p) && Date.parse(p.updatedAt) >= now - COST_JOB_STALE_MS;

/**
 * Whether a run reads a credential's no-access days: asked for it (its credential), or one of the
 * jobs rereadJobsFor names for that day, whoever asked (a "Run now", or the other Cloudflare token's
 * re-read: both are the same job and day, and a press hands that run back).
 */
export function readsCredential(p: Pick<CostJobProgress, 'credential' | 'job' | 'day'>, credential: CostAccessCredential, now: Date): boolean {
  if (p.credential === credential) return true;
  return rereadJobsFor(credential, now).some((j) => j.job === p.job && j.day === p.day);
}

/** cost_job_progress row → CostJobProgress (admin-api), tolerant of a row written by an older collector. */
export function costJobProgressOf(r: Record<string, unknown>): CostJobProgress {
  const s = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const status = (COST_JOB_PROGRESS_STATUSES as readonly string[]).includes(String(r.status)) ? (r.status as CostJobProgressStatus) : 'queued';
  const step = r.step === 'day' || r.step === 'earlier' || r.step === 'run' ? r.step : null;
  return {
    id: String(r.id),
    job: isCostJobKind(r.job) ? r.job : 'hourly',
    day: s(r.day),
    credential: s(r.credential) as CostAccessCredential | null,
    origin: (COST_JOB_ORIGINS as readonly string[]).includes(String(r.origin)) ? (r.origin as CostJobOrigin) : 'run_now',
    status,
    step,
    done: n(r.done),
    total: n(r.total),
    rangeFrom: s(r.range_from),
    rangeTo: s(r.range_to),
    attempts: n(r.attempts),
    detail: s(r.detail),
    unread: n(r.unread),
    queuedAt: String(r.queued_at ?? ''),
    startedAt: s(r.started_at),
    finishedAt: s(r.finished_at),
    updatedAt: String(r.updated_at ?? r.queued_at ?? ''),
  };
}
