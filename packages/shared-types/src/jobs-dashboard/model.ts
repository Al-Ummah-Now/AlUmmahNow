/**
 * The jobs dashboard's contract (docs/admin/JOBS-DASHBOARD.md): every background job family of the platform,
 * seen through one projection. The sources keep their own tables; a source change becomes a `JobSnapshot`
 * (adapters.ts), and `projectJob` (reducer.ts) folds snapshots into one head row, its attempts and its log.
 *
 * Nothing here carries free text from a job: reasons are codes, items are ids. Names are read when shown.
 */
export const JOB_PIPELINES = ['media', 'captions', 'shorts', 'dub', 'imports', 'publish', 'review', 'mail', 'duplicates', 'social', 'notes', 'apps', 'cost', 'checks', 'admin', 'events'] as const;
export type JobPipeline = (typeof JOB_PIPELINES)[number];
export const isJobPipeline = (v: unknown): v is JobPipeline => (JOB_PIPELINES as readonly unknown[]).includes(v);

/**
 * `waiting`: held by something other than a worker (a budget, another job, a person's choice); never counted as queued.
 * `dlq`: the queue gave the delivery up; it takes the place of `failed` for the same run.
 */
export const JOB_STATES = ['queued', 'waiting', 'running', 'retrying', 'cancelling', 'succeeded', 'skipped', 'failed', 'dlq', 'cancelled'] as const;
export type JobState = (typeof JOB_STATES)[number];
export const isJobState = (v: unknown): v is JobState => (JOB_STATES as readonly unknown[]).includes(v);
export const JOB_OPEN_STATES = ['queued', 'waiting', 'running', 'retrying', 'cancelling'] as const satisfies readonly JobState[];
export const JOB_FAULT_STATES = ['failed', 'dlq'] as const satisfies readonly JobState[];
export const isOpenJobState = (s: string): boolean => (JOB_OPEN_STATES as readonly string[]).includes(s);
/** Ended in a way throughput and failure rate count (a skip or a cancel is neither). */
export const isCountedJobState = (s: string): boolean => s === 'succeeded' || s === 'failed' || s === 'dlq';

/** The states the page filters by; a filter stands for one or more states. */
export const JOB_STATE_FILTERS = {
  running: ['running', 'cancelling'],
  queued: ['queued', 'retrying'],
  waiting: ['waiting'],
  failed: ['failed'],
  dlq: ['dlq'],
  succeeded: ['succeeded', 'skipped'],
  cancelled: ['cancelled'],
} as const satisfies Record<string, readonly JobState[]>;
export type JobStateFilter = keyof typeof JOB_STATE_FILTERS;
export const JOB_STATE_FILTER_KEYS = Object.keys(JOB_STATE_FILTERS) as JobStateFilter[];
export const jobStateFilterOf = (state: JobState): JobStateFilter => JOB_STATE_FILTER_KEYS.find((k) => (JOB_STATE_FILTERS[k] as readonly JobState[]).includes(state))!;

/** Who sees a job: every admin with ops:read, or super admins only (child safety work, even in totals). */
export type JobScope = 'admin' | 'super';

/** The stores a job comes from. `queue`: workers without a job row send the event themselves. */
export type JobSourceDb = 'search' | 'reports' | 'costs' | 'status';
export const JOB_SOURCE_DBS: readonly JobSourceDb[] = ['search', 'reports', 'costs', 'status'];

export interface JobItem {
  kind: string;
  id: string;
}

/** One source's view of a job at one moment. Times are Unix ms. */
export interface JobSnapshot {
  /** `<source>:<native id>` */
  id: string;
  src: string;
  pipeline: JobPipeline;
  kind: string;
  scope?: JobScope;
  item?: JobItem | null;
  channelId?: string | null;
  state: JobState;
  phase?: string | null;
  reason?: string | null;
  /** The try within this run, 1-based; 0 before the first one starts */
  attempt?: number;
  maxAttempts?: number | null;
  /** The source's own token for a run: another one is a new run even when the last never ended */
  run?: string | null;
  /** 0–100 */
  progress?: number | null;
  createdAt: number;
  updatedAt: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  nextRunAt?: number | null;
  /** The source's running cost total, in millionths of a dollar. It may start again with a retry */
  costMicros?: number;
  /** What a retry or a cancel needs to name the job to its source. Ids only. */
  ref?: Record<string, string>;
}

/** One change on its way to the projection. */
export interface JobEvent {
  /** Unique per change; the same one twice is applied once */
  eid: string;
  at: number;
  /** Outbox position; 0 for events sent by a worker */
  seq: number;
  job: JobSnapshot;
}

/** One row of job_head. */
export interface JobHead {
  id: string;
  scope: JobScope;
  src: string;
  pipeline: JobPipeline;
  kind: string;
  item_kind: string | null;
  item_id: string | null;
  channel_id: string | null;
  state: JobState;
  phase: string | null;
  reason: string | null;
  generation: number;
  attempt: number;
  max_attempts: number | null;
  /** Counts every attempt of every run: the key of job_attempt */
  attempt_seq: number;
  revision: number;
  run: string | null;
  progress: number | null;
  created_ms: number;
  updated_ms: number;
  /** When the current wait began (queued work only) */
  queued_ms: number | null;
  started_ms: number | null;
  finished_ms: number | null;
  next_run_ms: number | null;
  /** The source's own cost total as it last said it */
  run_cost: number;
  /** Everything the job ever cost; its growth is booked to job_spend */
  spend: number;
  /** The last run whose end was counted in job_hour */
  counted_gen: number;
  ref: string | null;
  ord_at: number;
  ord_seq: number;
  last_eid: string;
}

export interface JobAttemptRow {
  job_id: string;
  seq: number;
  generation: number;
  attempt: number;
  state: JobState;
  reason: string | null;
  /** When it started working; null while it waits for a worker */
  started_ms: number | null;
  finished_ms: number | null;
}

/** What a log line says; the page words it. */
export const JOB_EVENT_CODES = ['created', 'queued', 'waiting', 'started', 'phase', 'progress', 'retrying', 'cancelling', 'succeeded', 'skipped', 'failed', 'dlq', 'cancelled', 'late'] as const;
export type JobEventCode = (typeof JOB_EVENT_CODES)[number];

export interface JobEventRow {
  job_id: string;
  seq: number;
  at_ms: number;
  eid: string;
  code: JobEventCode;
  phase: string | null;
  reason: string | null;
  progress: number | null;
}

export const JOB_RETENTION_DAYS = 30;
export const JOB_LIST_DEFAULT = 50;
export const JOB_LIST_MAX = 100;
export const JOB_RANGE_MAX_DAYS = 31;
export const JOB_ATTEMPTS_PAGE = 20;
export const JOB_EVENTS_PAGE = 100;
export const JOB_BULK_PAGE = 50;
export const JOB_BULK_MAX = 1000;
export const JOB_BULK_PREVIEW_MINUTES = 10;
/** A source whose changes have not been read for this long is shown as behind (two missed five-minute ticks). */
export const JOB_SOURCE_STALE_MS = 11 * 60_000;
