/**
 * The videos admin's Shorts jobs page (Operations › Shorts jobs; wiki AUN-SHORTS-SUGGEST and
 * AUN-SHORTS-EXTRACT, "Admin jobs"): Short suggestion runs (`short_suggestion_runs`) and Short
 * exports (`short_extractions`) with the range's numbers on top, then the jobs, their state, reason,
 * the current attempt's log and Retry / Cancel.
 *
 * Read by every admin; Retry and Cancel need creators:manage (admin-api checks and audits them).
 * Failures that give up are also flagged on the Errors page with a Retry (needs-action keys below).
 */
import type { ShortExtractionStatus } from './short-extract';
import type { ShortSuggestionRunStatus, ShortSuggestionRunTrigger, ShortSuggestionTranscriptSource } from './short-suggestions';

export const ADMIN_SHORTS_JOB_KINDS = ['suggest', 'extract'] as const;
export type AdminShortsJobKind = (typeof ADMIN_SHORTS_JOB_KINDS)[number];

/** The state tabs: still working, failed, done (ready), cancelled (exports only), everything. */
export const ADMIN_SHORTS_JOB_STATES = ['active', 'failed', 'ready', 'cancelled', 'all'] as const;
export type AdminShortsJobState = (typeof ADMIN_SHORTS_JOB_STATES)[number];

/** Range presets of the page (the numbers and the list): the last N days, UTC days, today included. */
export const ADMIN_SHORTS_JOB_RANGES = ['1d', '7d', '30d', '90d'] as const;
export type AdminShortsJobRange = (typeof ADMIN_SHORTS_JOB_RANGES)[number];
export const ADMIN_SHORTS_JOB_DEFAULT_RANGE: AdminShortsJobRange = '7d';
/** The longest range a query may ask for, days (the queries read the created_at indexes, never the whole table). */
export const ADMIN_SHORTS_JOB_MAX_RANGE_DAYS = 92;
export const ADMIN_SHORTS_JOBS_PAGE_MAX = 100;
/** Log lines kept per job (the newest); the page shows the current attempt's and the rest behind "Earlier attempts". */
export const SHORTS_JOB_LOG_LIMIT = 100;
/** Owners listed under "Allowances this month", most used first. */
export const ADMIN_SHORTS_ALLOWANCE_ROWS = 10;

/** Statuses of each kind that are still working. */
export const ADMIN_SHORTS_ACTIVE_RUN_STATUSES: readonly ShortSuggestionRunStatus[] = ['waiting_captions', 'waiting_audio', 'analyzing'];
export const ADMIN_SHORTS_ACTIVE_EXTRACT_STATUSES: readonly ShortExtractionStatus[] = ['queued', 'rendering', 'processing'];

/** What a log line says happened (a code; the page words it). */
export const SHORTS_JOB_LOG_EVENTS = [
  'created',
  'waiting_captions',
  'waiting_audio',
  'audio_ready',
  'audio_failed',
  'queued',
  'attempt_started',
  'windows_failed',
  'retry_scheduled',
  'rendering',
  'rendered',
  'processing',
  'ready',
  'failed',
  'cancelled',
  'retried',
] as const;
export type ShortsJobLogEvent = (typeof SHORTS_JOB_LOG_EVENTS)[number];

export interface ShortsJobLogEntry {
  at: string;
  /** 1 for the first try; each Retry (creator's or admin's) starts the next round */
  round: number;
  /** The queue attempt within the round, when there is one */
  attempt: number | null;
  event: ShortsJobLogEvent;
  /** A reason code or a short plain fact (never a raw error or personal data) */
  detail: string | null;
  /** Who acted, for admin Retry / Cancel (an admin id) */
  actorId: string | null;
}

/** One suggestion run as the admin lists it. */
export interface AdminShortSuggestionRun {
  kind: 'suggest';
  id: string;
  videoId: string;
  videoTitle: string | null;
  channelId: string;
  ownerId: string;
  requestedBy: string;
  trigger: ShortSuggestionRunTrigger;
  status: ShortSuggestionRunStatus;
  /** A reason code (ShortSuggestionRunError or 'cancelled') */
  error: string | null;
  model: string | null;
  promptVersion: number | null;
  round: number;
  /** The processor's queue attempt in this round (0 before the analysis starts) */
  attempt: number;
  transcriptSource: ShortSuggestionTranscriptSource | null;
  transcriptLanguage: string | null;
  captionJobId: string | null;
  durationSec: number;
  /** Minutes held or charged against the owner's monthly hours (0 when failed or free) */
  countedMinutes: number;
  /** Suggestions the run wrote (null before it finishes or for runs older than the count) */
  suggestionsMade: number | null;
  /** Of those, still listed (not dismissed) and made into a Short */
  suggestionsKept: number;
  suggestionsUsed: number;
  neuronsUsed: number;
  /** neuronsUsed at the Workers AI list price (what ai_usage_daily records for it) */
  costUsd: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** The newest log line of the current round */
  lastLog: ShortsJobLogEntry | null;
}

/** One Short export as the admin lists it. */
export interface AdminShortExtraction {
  kind: 'extract';
  id: string;
  sourceVideoId: string;
  sourceTitle: string | null;
  targetVideoId: string | null;
  channelId: string;
  ownerId: string;
  createdBy: string;
  status: ShortExtractionStatus;
  error: string | null;
  progress: number;
  /** 1 for the first try; each Retry adds one */
  attempts: number;
  startSec: number;
  endSec: number;
  suggestionId: string | null;
  /** Counted in this month's allowance ('YYYY-MM'), once ready */
  countedMonth: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  lastLog: ShortsJobLogEntry | null;
}

export type AdminShortsJob = AdminShortSuggestionRun | AdminShortExtraction;

export interface AdminShortsJobsPage {
  kind: AdminShortsJobKind;
  jobs: AdminShortsJob[];
  nextCursor: string | null;
  /** Jobs of the kind in the range per tab (the tabs' counts) */
  counts: Partial<Record<AdminShortsJobState, number>>;
}

/** A job with its current round's log and how many earlier lines there are. */
export interface AdminShortsJobDetail {
  job: AdminShortsJob;
  log: ShortsJobLogEntry[];
  earlierLogLines: number;
  /** A suggestion run's suggestions (newest run's view), at most 8 */
  suggestions?: Array<{ id: string; startSec: number; endSec: number; titleEn: string; titleAr: string; score: number; status: string; extractedVideoId: string | null }>;
  /** An export's render as the media worker left it (read-only: Studio finishes the hand-off) */
  render?: 'queued' | 'rendering' | 'ready' | 'failed' | 'missing' | null;
}

export interface AdminShortsReasonCount {
  reason: string;
  count: number;
}

/** The numbers on top of the page for a range. */
export interface AdminShortsJobsSummary {
  range: { from: string; to: string; days: number };
  suggest: {
    runs: number;
    ready: number;
    failed: number;
    active: number;
    manual: number;
    auto: number;
    /** ready / (ready + failed); null with nothing finished */
    successRate: number | null;
    failuresByReason: AdminShortsReasonCount[];
    /** From the request to ready, seconds */
    avgSeconds: number | null;
    medianSeconds: number | null;
    minutesAnalysed: number;
    suggestionsMade: number;
    /** suggestionsMade / ready runs that report a count */
    suggestionsPerRun: number | null;
    suggestionsUsed: number;
    /** Made into a Short / made; null with none made */
    usedShare: number | null;
    neurons: number;
    /** neurons at the Workers AI list price: the runs' own estimate, next to what Costs measured (aiSpend) */
    estimatedUsd: number;
  };
  extract: {
    total: number;
    made: number;
    failed: number;
    active: number;
    cancelled: number;
    successRate: number | null;
    failuresByReason: AdminShortsReasonCount[];
    avgSeconds: number | null;
    medianSeconds: number | null;
    /** Made from a suggestion */
    fromSuggestions: number;
  };
  /** This month's use against each owner's tier, most used first */
  allowances: {
    month: string;
    suggest: Array<{ ownerId: string; tierId: string | null; unlimited: boolean; manualMinutes: number; autoMinutes: number; manualLimitMinutes: number; autoLimitMinutes: number }>;
    extract: Array<{ ownerId: string; tierId: string | null; unlimited: boolean; made: number; limit: number }>;
  };
  /** The master switches (Features page), so the page says when a feature is off */
  switches: { shortsSuggest: boolean; shortsSuggestAuto: boolean; shortsExtract: boolean };
  /**
   * The range's Short suggestions AI spend from REPORTS_DB ai_usage_daily (feature shorts_suggest),
   * the same rows Costs › AI spend reads. Filled in by admin-api; null when unreadable.
   */
  aiSpend?: { usd: number; neurons: number; calls: number } | null;
}

/** Needs-action keys (Errors page): one item per job, reported when it gives up, resolved when it later succeeds. */
export const shortSuggestRunNeedsActionKey = (runId: string) => `short-suggest:${runId}`;
export const shortExtractNeedsActionKey = (extractId: string) => `short-extract:${extractId}`;
/** api-videos internal paths the Errors page's Retry calls (registered in admin-api lib/errors-actions.ts). */
export const SHORTS_RUN_RETRY_PATH = '/internal/shorts/runs/retry';
export const SHORTS_EXTRACT_RETRY_PATH = '/internal/shorts/extracts/retry';

/** The range's first and last UTC day (YYYY-MM-DD) for a preset ending today. */
export function shortsJobRangeDays(range: AdminShortsJobRange, now: Date): { from: string; to: string; days: number } {
  const days = Number(range.replace('d', ''));
  const to = now.toISOString().slice(0, 10);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
  return { from: start.toISOString().slice(0, 10), to, days };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A custom range from the page (from/to days, UTC), checked and bounded: null when either day is
 * malformed, the order is wrong or it is longer than ADMIN_SHORTS_JOB_MAX_RANGE_DAYS.
 */
export function parseShortsJobRange(from: string | undefined, to: string | undefined): { from: string; to: string; days: number } | null {
  if (!from || !to || !DAY.test(from) || !DAY.test(to)) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  const days = Math.round((b - a) / 86_400_000) + 1;
  return days > ADMIN_SHORTS_JOB_MAX_RANGE_DAYS ? null : { from, to, days };
}

/** The ISO bounds a range's queries use: [from 00:00, to+1 00:00). */
export function shortsJobRangeBounds(range: { from: string; to: string }): { start: string; end: string } {
  const end = new Date(Date.parse(`${range.to}T00:00:00Z`) + 86_400_000).toISOString();
  return { start: `${range.from}T00:00:00.000Z`, end };
}

/** Median of a sorted list (null when empty). */
export function medianOf(sorted: readonly number[]): number | null {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
