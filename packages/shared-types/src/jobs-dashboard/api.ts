/** What admin-api's /api/ops/jobs answers and admin-web reads (docs/admin/JOBS-DASHBOARD.md, API). */
import type { JobEventCode, JobItem, JobPipeline, JobState, JobStateFilter } from './model.ts';

export const JOBS_API = '/api/ops/jobs';

export interface JobPipelineSummary {
  pipeline: JobPipeline;
  running: number;
  queued: number;
  waiting: number;
  failed: number;
  dlq: number;
  /** When the longest-waiting queued job became ready, Unix ms; null when the queue is clear */
  oldestQueuedAt: number | null;
  spendMicros: number;
}

export interface JobsSummary {
  asOf: number;
  zone: string;
  pipelines: JobPipelineSummary[];
  totals: {
    /** Runs that ended in the last 24 hours; a skip or a cancel is neither */
    succeeded: number;
    failed: number;
    /** 0–1, null when nothing ended */
    failureRate: number | null;
    oldest: { pipeline: JobPipeline; at: number } | null;
    spendMicros: number;
  };
  /** The last 24 hours, oldest first, one per hour */
  hours: { at: number; succeeded: number; failed: number }[];
  /** Where changes come from, and whether they are being read */
  sources: { name: string; readAt: number | null; behind: boolean }[];
}

export interface JobSummary {
  id: string;
  pipeline: JobPipeline;
  kind: string;
  item: (JobItem & { title: string | null }) | null;
  channel: { id: string; name: string | null } | null;
  state: JobState;
  phase: string | null;
  reason: string | null;
  attempt: number;
  maxAttempts: number | null;
  progress: number | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  nextRunAt: number | null;
  /**
   * In the list, for 'captions.recover-transcripts' only: how many lost transcripts were queued again and how
   * many are gone. Null while the job has no counts; absent for other jobs, and when they could not be read.
   */
  transcripts?: { recovered: number; gone: number } | null;
}

export interface JobsPage {
  asOf: number;
  jobs: JobSummary[];
  nextCursor: string | null;
  /** How many match; null when counting them would mean reading them */
  total: number | null;
}

export interface JobLine {
  at: number;
  code: JobEventCode;
  phase: string | null;
  reason: string | null;
  progress: number | null;
}
export interface JobAttempt {
  /** Names the attempt in the API; counts across every run */
  seq: number;
  run: number;
  attempt: number;
  state: JobState;
  reason: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}
export interface JobAttemptLog extends JobAttempt {
  lines: JobLine[];
  nextAfter: string | null;
}

export type JobActionName = 'retry' | 'cancel';
/** Why an action is not offered */
export type JobActionBlock = 'state' | 'unsupported' | 'permission' | 'pipeline_off' | 'actions_off' | 'pending' | 'erasure';
export interface JobActionState {
  allowed: boolean;
  why: JobActionBlock | null;
}

export type JobCommandState = 'queued' | 'running' | 'done' | 'rejected' | 'failed';
export interface JobCommand {
  id: string;
  jobId: string;
  action: JobActionName;
  state: JobCommandState;
  /** A code: why it was refused or failed */
  reason: string | null;
  createdAt: number;
}

export interface JobDetail extends JobSummary {
  asOf: number;
  /** Sent back with an action, so it never lands on a newer run */
  generation: number;
  revision: number;
  spendMicros: number;
  current: JobAttemptLog | null;
  previousAttempts: number;
  /** True when the dashboard first saw the job after it had started */
  partial: boolean;
  actions: Record<JobActionName, JobActionState>;
  command: JobCommand | null;
  links: { item: string | null; errors: string | null; source: string | null };
}

export interface JobAttemptsPage {
  attempts: JobAttempt[];
  nextBefore: number | null;
}

export interface JobExport {
  exportedAt: string;
  /** Ids only, no title or name: an erasure cannot reach a downloaded file */
  job: Omit<JobSummary, 'transcripts' | 'item' | 'channel' | 'createdAt' | 'updatedAt' | 'startedAt' | 'finishedAt' | 'nextRunAt'> & { item: { kind: string; id: string } | null; channel: { id: string } | null; createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null; nextRunAt: string | null; spendUsd: number };
  attempts: { run: number; attempt: number; state: JobState; reason: string | null; startedAt: string | null; finishedAt: string | null; lines: { at: string; event: JobEventCode; phase: string | null; reason: string | null; progress: number | null }[]; gap: boolean }[];
  /** Every retained attempt is here; lines older than the dashboard itself are not */
  gaps: string[];
}

export interface JobBulkPreview {
  id: string;
  pipeline: JobPipeline;
  count: number;
  /** Failed jobs that stay as they are, by reason */
  skipped: Partial<Record<'dead_letter' | 'unsupported' | 'permission' | 'over_limit', number>>;
  expiresAt: number;
}
export interface JobBulkRun {
  id: string;
  pipeline: JobPipeline;
  state: 'preview' | 'queued' | 'running' | 'done' | 'failed' | 'expired';
  total: number;
  queued: number;
  done: number;
  rejected: number;
  failed: number;
}

export interface JobActionSettings {
  /** The `jobsDashboardActions` switch */
  on: boolean;
  /** The pipelines whose Retry and Cancel are on */
  pipelines: JobPipeline[];
  /** May change the list: super admins */
  canManage: boolean;
}
export const JOB_ACTIONS_SETTINGS_KEY = 'jobs-dashboard-actions';

export interface JobsQuery {
  pipeline?: JobPipeline;
  state?: JobStateFilter;
  channelId?: string;
  kind?: string;
  targetKind?: string;
  targetId?: string;
  from?: number;
  to?: number;
  cursor?: string;
  limit?: number;
}
