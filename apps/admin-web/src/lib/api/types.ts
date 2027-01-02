/**
 * API Types for Admin Web
 *
 * Shared types used by admin API functions.
 * These are separated from server action files since 'use server'
 * files can only export async functions.
 */

import type { AiRow } from '@/lib/moderation/evidence';
import type { ProcessingRetryPlan, ProcessingRetryResult, ReportedAdView, StaleReason } from '@al-ummah/shared-types';
export type { ProcessingRetryResult };
import type { AdminJob, AiCheckResult, AiModerationConfig, AiQueueSort, AiQueueTab, AiUsageDay, IndexRepair, ModerationCategoryPolicy, ModerationSignal, OwnershipDrift, SearchDrift, TroubleshootJobs, TroubleshootStatus, TroubleshootTokenCheck, TroubleshootTokenView } from '@al-ummah/shared-types';

import type {
  Report,
  ReportedItemSummary,
  ReportOutcomeOption,
  ReportReason,
  ReportStatus,
  ReportableEntityType,
  ModerationAction,
} from '@al-ummah/shared-types';

// Moderation API types
export interface ListReportsParams {
  status?: ReportStatus;
  entity_type?: ReportableEntityType;
  reason?: ReportReason;
  entity_id?: string;
  reporter_id?: string;
  limit?: number;
  offset?: number;
}

export interface ListReportsResponse {
  reports: Report[];
  /** Counted up to 1000 */
  total: number;
  /** There are more than `total` */
  totalCapped?: boolean;
  /** Open child safety reports, whatever the filters */
  openChildSafety?: number;
  limit: number;
  offset: number;
}

/** GET /api/moderation/reports/:id */
export interface ReportDetail {
  report: Report;
  outcomes: ReportOutcomeOption[];
  /** The reported item as it is now, or the copy its report keeps */
  item?: ReportedItemSummary;
  /** A child safety report, for a super admin: the page that opens a case for exactly this item (null: none does), and whether a record of it was kept */
  intake?: { url: string | null; evidence: boolean } | null;
  /** An ad: the version that was reported. Null when it can't be read */
  ad?: ReportedAdView | null;
}

export interface TakeActionParams {
  action: ModerationAction;
  notes?: string;
}

// Video section index status (admin-api GET /api/indices?operation=status)
export interface IndexStatusEntry {
  name: string;
  lastUpdated: string;
  count: number;
  stale: boolean;
}

export interface IndexStats {
  indices: IndexStatusEntry[];
  totalVideos: number;
  /** False until the admin job has counted the videos stored before the count existed (admin-api #191) */
  totalVideosCounted?: boolean;
}

export interface ActionResponse {
  report: Report;
  contentAction: {
    performed: boolean;
    action: string;
    notes?: string;
  };
}

// ---------- AI moderation (Epic 28) ----------

/** GET /api/moderation/ai/queue: one tab under its filters (docs/admin/QUEUES.md). */
export interface AiQueueQuery {
  tab: AiQueueTab;
  sort: AiQueueSort;
  limit: number;
  offset: number;
  q?: string;
  type?: string;
  category?: string;
  language?: string;
  result?: AiCheckResult | string;
}

export interface AiAuditRow {
  id: string;
  action: string;
  actor_type: 'ai' | 'user';
  actor_id: string | null;
  model: string | null;
  category: string | null;
  score: number | null;
  reason: string | null;
  created_at: string;
}

export interface AiSubjectContent {
  available: boolean;
  text: string | null;
  hidden: boolean;
  hiddenByModeration: boolean;
  canHide: boolean;
}

export interface AiSignalDetail {
  signal: ModerationSignal;
  actions: AiAuditRow[];
  content: AiSubjectContent | null;
  /** The signal as its row in the queue: names, place, how it stands (absent from an older admin-api during a release) */
  item?: AiRow | null;
}

export type AiConfigView = AiModerationConfig & { updatedAt: string | null; updatedBy: string | null; canEdit?: boolean };

export interface AiConfigPatch {
  enabled?: boolean;
  dailyNeuronCap?: number;
  /** Live chat's part of the daily cap, 0 to 1 */
  liveChatShare?: number;
  extensionsEnabled?: boolean;
  policies?: Record<string, Partial<ModerationCategoryPolicy>>;
}

export interface AiUsageView {
  days: number;
  since: string;
  rows: AiUsageDay[];
  today: { day: string; neurons: number; usd: number };
  dailyNeuronCap: number | null;
}

// ---------- Contact us inbox (admin-api /api/contact) ----------

/** Read/unread is separate (read_at): a new message is open and unread. */
export type ContactStatus = 'open' | 'in_progress' | 'replied' | 'closed' | 'spam';
/** The Turnstile outcome when it was sent; null for older messages. */
export type ContactBotVerdict = 'pass' | 'fail' | 'missing' | 'error' | 'off' | 'bypass';
export type ContactSpamReason = 'turnstile' | 'content' | 'admin';
export type ContactTopic = 'general' | 'account' | 'problem' | 'content' | 'partnership';

export interface ContactMessage {
  id: string;
  status: ContactStatus;
  topic: ContactTopic;
  name: string;
  email: string;
  message: string;
  user_id: string | null;
  locale: 'en' | 'ar';
  page_url: string | null;
  user_agent: string | null;
  assignee_id: string | null;
  assignee_email: string | null;
  notify_status: string | null;
  ack_status: string | null;
  /** Set while an email of this message has finally failed to send */
  send_failed_at: string | null;
  delivery_error: string | null;
  /** When it was first read; null = unread */
  read_at?: string | null;
  bot_verdict?: ContactBotVerdict | null;
  spam_reason?: ContactSpamReason | null;
  created_at: string;
  updated_at: string;
}

export interface ContactNote {
  id: string;
  message_id: string;
  kind: 'note' | 'reply';
  body: string;
  author_id: string;
  author_email: string | null;
  email_to: string | null;
  email_subject: string | null;
  email_status: string | null;
  email_id: string | null;
  email_error?: string | null;
  created_at: string;
}

export interface ContactListResponse {
  messages: ContactMessage[];
  total: number;
  limit: number;
  offset: number;
}

export type ContactCounts = Record<ContactStatus | 'send_failed' | 'unread', number>;
/** One change for many messages (POST /api/contact/messages/bulk); exactly one field. */
export type ContactBulkChange = { status: ContactStatus } | { read: boolean } | { assignee: string | null } | { delete: true };
export interface ContactBulkResult { ok: string[]; missing: string[] }
/** An admin a message can be assigned to (GET /api/contact/staff), shaped as a suggestion. */
export interface ContactStaffItem { kind: 'user'; id: string; label: string; secondary: string | null; imageUrl: null }
export type ContactMailKind = 'notify' | 'ack' | 'reply';

// Upload processing health (admin-api /api/processing; incident 2026-11-10)
export type ProcessingIssueKind = 'encode_failed' | 'needs_reupload' | 'stalled';
export interface ProcessingIssue { kind: ProcessingIssueKind; reason?: string; at: string }
export interface BunnyState { status?: number; encodeProgress?: number; availableResolutions?: string | null; length?: number; storageSize?: number; error?: string }
export interface ProcessingCheckState {
  loopId: string;
  startedAt: string;
  attempt: number;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  finishedAt?: string;
  outcome?: string;
  bunnyStatus?: number;
  bunnyProgress?: number;
  restarts?: number;
}
export interface ProcessingVideoRow {
  id: string;
  title?: string;
  channelId?: string;
  userId?: string;
  dateCreated?: string;
  dateModified?: string;
  uploadStatus?: string;
  isPublic?: boolean;
  availableResolutions: string[];
  thumbnailUrl?: string;
  processingIssue: ProcessingIssue | null;
  processingCheck: ProcessingCheckState | null;
  /** The R2 copy's state; null without one, absent from an older api-videos */
  r2Status?: string | null;
  /** null: Bunny has no such video; undefined: not fetched */
  bunny?: BunnyState | null;
  /** The R2 transcode's own state, times and progress (0..1); null without one, absent from an older api-videos */
  r2?: { status: string; progress: number | null; queuedAt: string | null; startedAt: string | null; failedAt: string | null } | null;
  /** What Retry processing does for it now (shared-types planProcessingRetry); absent from an older api-videos */
  retryPlan?: ProcessingRetryPlan;
}
/** GET /api/processing/counts: videos per filter of the Processing page and the failures of the last day */
export interface ProcessingCounts {
  counts: Record<'stuck' | 'transcoding' | 'queued' | 'stalled' | 'failed' | 'needs_reupload' | 'flagged', number>;
  failedLast24h: number;
  /** More videos than one count reads: the numbers are lower bounds */
  partial: boolean;
}
export interface ReconcilerStats {
  lastRunAt: string;
  scanned: number;
  notReady: number;
  loopsStarted: number;
  alreadyActive: number;
  flagged: { needsReupload: number; stalled: number; failed: number };
  errors: number;
  durationMs: number;
}
export interface ProcessingVideosResponse { items: ProcessingVideoRow[]; scanned: number; truncated?: boolean; /** Where the next page starts; null or absent: no more */ nextOffset?: number | null; reconciler: ReconcilerStats | null }
export interface ProcessingDeadLetter { id: string; dlq: string; attempts: number; failureReason: string | null; receivedAt: string | number; videoId?: string }
/** An account erasure step that failed after its retries (#616). */
export interface ErasureDeadLetter {
  id: string;
  step: 'UserDataErased' | 'ContactDataErase';
  userId?: string;
  attempts: number;
  failureReason: string | null;
  receivedAt: string | number;
}
export interface ProcessingErrorsResponse {
  videos: Pick<ProcessingVideoRow, 'id' | 'title' | 'channelId' | 'userId' | 'uploadStatus' | 'processingIssue' | 'dateCreated' | 'dateModified'>[];
  /** There are more than these: the Processing page has them all */
  moreVideos?: boolean;
  /** True when the candidate scan hit its cap before finishing */
  truncated?: boolean;
  deadLetters: ProcessingDeadLetter[];
  moreDeadLetters?: boolean;
  deadLettersUnavailable?: boolean;
  erasureDeadLettersUnavailable?: boolean;
  /** Absent from older api-videos builds */
  erasureDeadLetters?: ErasureDeadLetter[];
  /** Thumbnail aspect repair runs that failed after their retries */
  thumbnailRuns?: Pick<ThumbnailRun, 'id' | 'params' | 'attempts' | 'lastError' | 'updatedAt' | 'finishedAt'>[];
  /** Videos the latest every-video thumbnail check flagged and not fixed since (absent from older builds) */
  thumbnailFlagged?: ThumbnailFlagged | null;
  /** Ownership index short of the objects in R2 (admin lists miss content), per kind (absent from older builds) */
  indexDrift?: IndexDrift[];
  /** Search tables short of the indexable objects in R2, per entity (absent from older builds) */
  searchDrift?: SearchIndexDrift[];
  /** Admin list counts and indexes the admin job has not filled yet (null: filled; absent from older builds) */
  adminLists?: { creators: boolean; posts: boolean; videosCounted: boolean; rebuild: AdminJob | null } | null;
  /** Per-object index repairs: pending count, failed ones (Retry) and the latest repair job (absent from older builds) */
  indexRepairs?: IndexRepairs | null;
  /** Latest reconcile/rebuild job of each index, with its progress (absent from older builds) */
  indexMaintenance?: { index: string; job: AdminJob }[];
  reconciler: ReconcilerStats | null;
}
/** A finished index pass found the admin lists' index short of what R2 holds; `rebuild` is the latest rebuild job. */
export type IndexDrift = OwnershipDrift & { rebuild: AdminJob | null };
/** A finished search reconcile pass found rows missing; `rebuild` is the latest reconcile job. */
export type SearchIndexDrift = SearchDrift & { rebuild: AdminJob | null };
export interface IndexRepairs { pending: number; failedTotal: number; failed: IndexRepair[]; job: AdminJob | null }
/** Index the Rebuild button targets: an ownership kind or a search table. */
export type IndexRebuildKind = 'video' | 'channel' | 'profile' | 'playlist' | 'stream' | 'admin-lists' | `search:${'video' | 'channel' | 'playlist' | 'post'}`;

/** Every rebuildable index, in the order the Errors page's Index rebuilds lists them. */
export const INDEX_REBUILD_KINDS: readonly IndexRebuildKind[] = ['admin-lists', 'video', 'channel', 'profile', 'playlist', 'stream', 'search:video', 'search:channel', 'search:playlist', 'search:post'];

/** One index on the Errors page's Index rebuilds (super admins): its latest run, and whether a check flagged it. */
export interface IndexRebuildState {
  kind: IndexRebuildKind;
  /** The latest run, by an admin or the weekly maintenance ('system'); null when it never ran */
  job: AdminJob | null;
  /** Out of sync, or (admin-lists) the counts not filled yet */
  flagged: boolean;
}
/** Wrong-shape thumbnails an admin replaces by hand (imported or custom: never auto-replaced). */
export interface ThumbnailFlagged {
  runId: string;
  checkedAt: string;
  total: number;
  items: { videoId: string; reason?: string; title?: string; channelId?: string }[];
}
/** Per-video result of the thumbnail aspect check (api-videos lib/thumbnail/repair.ts). */
export type ThumbnailOutcome = 'ok' | 'replaced' | 'would_replace' | 'flagged' | 'skipped' | 'error';
export interface ThumbnailRunResult {
  dryRun: boolean;
  checked: number;
  counts: Partial<Record<ThumbnailOutcome, number>>;
  items: { videoId: string; outcome: ThumbnailOutcome; reason?: string; previousThumbnailUrl?: string }[];
}
/** A thumbnail repair run: an admin job (queued, retried, failed runs land on Errors). */
export interface ThumbnailRun {
  id: string;
  status: 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed';
  params: { dryRun?: boolean; ids?: string[] };
  attempts: number;
  lastError: string | null;
  result: Partial<ThumbnailRunResult> | null;
  actorId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}
export interface SyncPreview {
  videoId: string;
  found?: boolean;
  plan?: { outcome: string; phase: string; patch: Record<string, unknown>; unset: string[]; reason?: string };
  bunny?: BunnyState | null;
  ours?: { uploadStatus?: string; availableResolutions?: string[] };
  started?: boolean;
  why?: string;
  error?: string;
}
export interface SyncResponse { dryRun: boolean; results: SyncPreview[] }

// Stale uploads (admin-api /api/uploads/stale → api-videos /internal/uploads; lib/uploads/reaper.ts)
export type StaleUploadTarget = 'abandoned' | 'orphan';
export type StaleUploadStatus = 'checking' | 'warned' | 'would_delete' | 'deleted' | 'kept' | 'skipped' | 'failed';
export type ReaperMode = 'dry-run' | 'live';

export interface StaleUploadItem {
  videoId: string;
  target: StaleUploadTarget;
  status: StaleUploadStatus;
  /** In English; `why` is its code with the values, missing in results from before the codes */
  reason?: string;
  why?: StaleReason;
  nextCheckAt?: string;
  checks: number;
  firstSeenAt: string;
  lastCheckedAt?: string;
  updatedAt: string;
  bunny?: { title?: string; status?: number; dateUploaded?: string; storageSize?: number; encodeProgress?: number } | null;
  record?: { title?: string; channelId?: string; userId?: string; uploadStatus?: string; dateCreated?: string; lastActivityAt?: string } | null;
  offset?: { value: number | null; at: string };
  force?: boolean;
  actor?: string;
  keptBy?: string;
  keptAt?: string;
  attempts?: number;
  lastError?: string;
  failedAt?: string;
  deletedAt?: string;
}

export interface ReaperSweep {
  lastRunAt: string;
  mode: ReaperMode;
  recordsScanned: number;
  abandonedCandidates: number;
  bunnyScanned: number;
  bunnyTotal: number;
  orphanCandidates: number;
  loopsStarted: number;
  skipped: number;
  errors: number;
  nextBunnyPage: number;
  durationMs: number;
}

export interface ReaperDeleteRow {
  key: string;
  at: string;
  videoId: string;
  target: StaleUploadTarget;
  actor: string;
  mode: ReaperMode;
  force: boolean;
  reason: string;
  state: 'started' | 'done';
  bunnyDeleted?: boolean;
  recordAbandoned?: boolean;
}

export interface StaleUploadDeadLetter { id: string; dlq: string; attempts: number; failureReason: string | null; receivedAt: string | number; videoId?: string }

export interface StaleUploadsResponse {
  items: StaleUploadItem[];
  /** The next page; null on the last one */
  nextCursor: string | null;
  /** Over every page */
  counts: Partial<Record<StaleUploadStatus, number>>;
  config: { mode: ReaperMode; updatedAt?: string; updatedBy?: string };
  sweep: ReaperSweep | null;
  audit: ReaperDeleteRow[];
  deadLetters: StaleUploadDeadLetter[];
}

export interface StaleUploadActionResult {
  results: { videoId: string; started?: boolean; kept?: boolean; why?: string }[];
}

// ---------- AI category suggestions (admin-api /api/category-suggestions) ----------

export type CategorySuggestionQueue = 'review' | 'needs_category' | 'flagged' | 'reviewed' | 'all';

export interface CategorySuggestionItem {
  videoId: string;
  status: 'pending' | 'done' | 'failed' | 'budget' | 'disabled' | 'empty';
  reason: string;
  category: string | null;
  confidence: number | null;
  options: Array<{ category: string; confidence: number }>;
  model: string | null;
  applied: boolean;
  outcome: 'pending' | 'accepted' | 'changed' | 'none';
  finalCategory: string | null;
  reviewedBy: string | null;
  attempts: number;
  lastError: string | null;
  updatedAt: number;
  video: { title: string | null; thumbnailUrl: string | null; channelName: string | null; channelId: string | null; isPublic: boolean | null; category: string | null; categorySource: string | null } | null;
}

export interface CategorySuggestionList {
  items: CategorySuggestionItem[];
  total: number;
  limit: number;
  offset: number;
  canEdit: boolean;
}

export interface CategorizeConfigView {
  enabled: boolean;
  dailyNeuronCap: number;
  threshold: number;
  updatedAt?: string | null;
  updatedBy?: string | null;
}

export interface CategorySuggestionStats {
  views: Record<CategorySuggestionQueue, number>;
  byStatus: Record<string, number>;
  byCategory: Array<{ category: string; videos: number; aiUnreviewed: number }>;
  publicUncategorized: number;
  config: CategorizeConfigView;
  usage: { day: string; calls: number; neurons: number; usd: number };
  /** The last backfill run, for who may run it; not there from an older admin-api */
  backfill?: CategoryBackfillRun | null;
  canEdit: boolean;
}

export interface CategoryBulkResult {
  videoId: string;
  ok: boolean;
  error?: string;
  category?: string | null;
}

export interface CategoryBackfillPage {
  dryRun: boolean;
  scanned: number;
  candidates: number;
  queued: number;
  alreadyHandled: number;
  withCategory: number;
  nextCursor: string | null;
  done: boolean;
}

/** The last page of a backfill run, the run's totals so far and when it ran. */
export interface CategoryBackfillRun {
  page: CategoryBackfillPage;
  totals: { scanned: number; queued: number };
  at: string;
}

/** A Short/video format backfill run (admin-api /api/video-format/runs/latest). */
export interface VideoFormatRunView {
  runId: string;
  dryRun: boolean;
  requestedBy?: string;
  status: 'running' | 'done';
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  nextCursor: string | null;
  lastError?: string;
  pagesDone: number;
  totals: {
    scanned: number;
    shorts: number;
    videos: number;
    overrides: number;
    live: number;
    unknown: number;
    oldRuleShorts: number;
    becameShorts: number;
    becameVideos: number;
    dimensionsStored: number;
    rechecking: number;
    flagged: number;
    errors: number;
  };
}

/** A video the Short/video rule cannot classify (no duration or encoded size, no choice). */
export interface FlaggedVideo {
  id: string;
  title?: string;
  channelId?: string;
  thumbnailUrl?: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  uploadStatus?: string;
  format: 'short' | 'video' | null;
  formatIssue: { reason: string; missing: Array<'duration' | 'dimensions'>; at: string } | null;
  dateCreated?: string;
}

export interface FlaggedVideoList {
  items: FlaggedVideo[];
  total: number;
  limit: number;
  offset: number;
}

// Delivery comparison (admin-api /api/media; media:manage; epic #687)

export type { DeliverySettings, DeliveryMode, DeliveryAssign } from '@al-ummah/shared-types';

/** GET /api/media/providers: the settings, each provider's health, and what makes them unsafe. */
export interface MediaProvidersView {
  settings: import('@al-ummah/shared-types').MediaSettings;
  health: import('@al-ummah/shared-types').MediaHealthSnapshot | null;
  problems: { problem: import('@al-ummah/shared-types').SettingsProblem; detail?: string }[];
}

/** Job counts and time to playable over the period (api-videos media_jobs); null when the table is not bound. */
export interface MediaJobsSummary {
  jobs: number;
  ready: number | null;
  failed: number | null;
  running: number | null;
  r2_seconds_to_playable: number | null;
  bunny_seconds_to_playable: number | null;
  video_seconds: number | null;
  container_seconds: number | null;
  bytes: number | null;
}

/** Player measurements per day and source (playback_qoe_daily, summed over device and country). */
export interface MediaQoeRow {
  day: string;
  provider: string;
  sessions: number;
  started: number;
  startup_ms_sum: number;
  rebuffers: number;
  rebuffer_ms: number;
  watch_ms: number;
  kbps_watch_s: number;
  peak_kbps_sum: number;
  switches: number;
  errors: number;
  fallbacks: number;
}

/** One cost input per day, source and metric (delivery_cost_daily, cron collector). */
export interface MediaCostRow {
  day: string;
  provider: string;
  metric: string;
  value: number;
}

/** What the transcoder is doing now (api-videos media_jobs; the admin's concurrent transcodes range). */
export interface MediaLive {
  transcoding: number;
  queued: number;
  /** The concurrent transcodes range enforced now (the admin's setting under the ceiling, autoscaled); null when unknown */
  rangeMin: number | null;
  rangeMax: number | null;
  /** The hard ceiling (the container's max_instances); null or absent when unknown */
  ceiling?: number | null;
  /**
   * How long transcodes took to start over the last days (api-videos lib/media/start-times.ts): the
   * attempt began → FFmpeg running, p50/p95 overall and per cold or warm start. Absent from older APIs.
   */
  startTimes?: {
    days: number;
    samples: number;
    p50Ms: number | null;
    p95Ms: number | null;
    cold: { samples: number; p50Ms: number | null; p95Ms: number | null };
    warm: { samples: number; p50Ms: number | null; p95Ms: number | null };
    coldReadyP50Ms: number | null;
    dispatchP50Ms: number | null;
  } | null;
  oldestQueuedAt: string | null;
  /** Age of the oldest waiting job by the server clock */
  oldestQueuedSeconds: number | null;
  at: string;
}

/** One provider's sums in one minute (realtime worker qoe-live.ts); ratios are derived on the page. */
export interface QoeLiveBucket {
  attempts: number;
  plays: number;
  startupMsSum: number;
  watchMs: number;
  rebufferMs: number;
  rebuffers: number;
  kbpsWatchS: number;
  errorSessions: number;
  fallbacks: number;
}

export interface QoeLiveMinute {
  /** UTC minute, e.g. 2026-11-12T10:41 */
  minute: string;
  bunny: QoeLiveBucket;
  r2: QoeLiveBucket;
}

/** The Delivery page's live playback view: the last 60 minutes and the plays now per serving source. */
export interface QoeLiveData {
  minutes: QoeLiveMinute[];
  now: { bunny: number; r2: number };
  at: string;
}

export interface MediaSummary {
  days: number;
  jobs: MediaJobsSummary | null;
  qoe: MediaQoeRow[];
  costs: MediaCostRow[];
  /** Absent from an older api-videos */
  live?: MediaLive;
  settings?: import('@al-ummah/shared-types').DeliverySettings;
}

export type MediaJobStatus = 'queued' | 'transcoding' | 'ready' | 'failed' | 'cancelled';

/** A video's latest R2 transcode (media_jobs). */
export interface MediaJob {
  video_id: string;
  job_id: string;
  status: MediaJobStatus | string;
  access: string;
  reason: string | null;
  attempts: number;
  queued_at: string;
  started_at: string | null;
  ready_at: string | null;
  failed_at: string | null;
  error: string | null;
  duration_seconds: number | null;
  bytes: number | null;
  objects: number | null;
  rungs: string | null;
  container_seconds: number | null;
  instance_type: string | null;
  bunny_ready_at: string | null;
  updated_at: string;
}

/** GET /api/media/troubleshoot: the transcode troubleshooting panel (videos admin → Delivery). */
export interface TranscodeTroubleshoot {
  /** Null when api-videos could not be read */
  jobs: TroubleshootJobs | null;
  status: TroubleshootStatus;
  token: TroubleshootTokenView;
}

/** A token test: which of the panel's read permissions the token has. */
export interface TroubleshootTokenTest {
  ok: boolean;
  checks: { name: TroubleshootTokenCheck; ok: boolean }[];
}
