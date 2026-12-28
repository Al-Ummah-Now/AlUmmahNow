/**
 * On-demand transcription jobs (AUN-CAPTIONS §5.1–5.4, P2).
 *
 * A creator asks for captions in the language spoken in a video. api-videos
 * checks access and reserves the caption minutes (caption-minutes.ts), stores
 * the job (SEARCH_DB `caption_jobs`) and finds its audio:
 * - the video review's 16 kHz chunks, while the review media still hold them, or
 * - an audio extraction by the media transcoder (TRANSCODE_QUEUE `caption_audio`),
 *   which writes the same chunk format under `captions-work/<jobId>/`.
 * The processor then transcribes the chunks (Workers AI Whisper; a fixture in
 * tests), filters the known hallucinations, finds the Quran with the
 * AUN-CAPTIONS matcher and writes a draft whose Quran spans are references only.
 * The creator reviews it in Studio; nothing reaches viewers until they publish.
 *
 * Every step is a queued job with retry; the last attempt fails the job,
 * refunds every minute and flags the admin (Errors page, Retry). An admin's
 * retry of a platform failure is free.
 */

import type { CaptionCue } from './captions';
import type { CaptionBudgetSpec } from './caption-settings';
import type { StudioMediaState, StudioSourceChoice } from './studio-export';

export const CAPTION_JOB_STATUSES = ['queued', 'waiting_budget', 'extracting', 'transcribing', 'translating', 'postprocessing', 'ready', 'failed', 'cancelled'] as const;
export type CaptionJobStatus = (typeof CAPTION_JOB_STATUSES)[number];

export const CAPTION_JOB_TERMINAL: readonly CaptionJobStatus[] = ['ready', 'failed', 'cancelled'];
export const isCaptionJobActive = (status: CaptionJobStatus) => !CAPTION_JOB_TERMINAL.includes(status);

/** Why a job failed (Studio maps each to an en/ar message). */
export const CAPTION_JOB_ERRORS = ['audio_unavailable', 'transcription_failed', 'no_speech', 'language_unsupported', 'draft_exists', 'video_gone', 'source_missing', 'source_changed', 'translation_failed', 'failed'] as const;
export type CaptionJobError = (typeof CAPTION_JOB_ERRORS)[number];

/**
 * What a lost job's row says (api-videos captions/lost.ts). Only the jobs dashboard shows it as it is ("It stopped
 * moving"); everyone else reads captionJobErrorOf.
 */
export const CAPTION_JOB_STALLED = 'stalled';

/** The error of a stored job as Studio and the admin pages know it. */
export function captionJobErrorOf(kind: string, stored: string | null | undefined): CaptionJobError | null {
  if (!stored) return null;
  if (stored === CAPTION_JOB_STALLED) return kind === 'translate' ? 'translation_failed' : 'transcription_failed';
  return stored as CaptionJobError;
}

/**
 * When a job that says nothing is lost: its message or its worker is gone. The one rule for every caption job, whoever
 * started it (api-videos captions/lost.ts sends such a job again once, then ends it; the kids check stops waiting for it).
 * - A day: `transcribing`, `translating` and `postprocessing` report before every step of some minutes, and `queued` is
 *   at most about two hours of retries and pacing.
 * - Three days for `waiting_budget`: it sleeps at most 12 hours at a time, and reports at least every
 *   CAPTION_TURN_REPORT_MS while other jobs go first.
 * - `extracting` waits in the transcoder's line, where nobody can report for it. After a day it is sent again; then it
 *   has as long as the queue keeps a message (4 days), so one that is still in line is never ended.
 */
export const CAPTION_JOB_LOST_MS = 24 * 60 * 60_000;
export const CAPTION_JOB_LOST_WAITING_MS = 3 * CAPTION_JOB_LOST_MS;
export const CAPTION_JOB_LOST_IN_LINE_MS = 4 * CAPTION_JOB_LOST_MS;
/** A job that waits for its turn says so again after this long. */
export const CAPTION_TURN_REPORT_MS = 6 * 60 * 60_000;

/** The silence after which a job in `status` is lost; `resends`: how often it was already sent again for that. */
export const captionJobLostAfterMs = (status: string, resends = 0): number =>
  status === 'waiting_budget' ? CAPTION_JOB_LOST_WAITING_MS : status === 'extracting' && resends > 0 ? CAPTION_JOB_LOST_IN_LINE_MS : CAPTION_JOB_LOST_MS;

export const isCaptionJobLost = (row: { status: string; updated_at: string; lost_resends?: number | null }, now: number): boolean =>
  isCaptionJobActive(row.status as CaptionJobStatus) && now - Date.parse(row.updated_at) > captionJobLostAfterMs(row.status, Number(row.lost_resends ?? 0));

/** isCaptionJobLost for the active rows of `caption_jobs` `t`; `p`: the placeholders of captionJobLostCutoffs, in its order. */
export const captionJobLostSql = (t: string, p: readonly [string, string, string]): string =>
  `(${t}.updated_at < CASE WHEN ${t}.status = 'waiting_budget' THEN ${p[1]} WHEN ${t}.status = 'extracting' AND ${t}.lost_resends > 0 THEN ${p[2]} ELSE ${p[0]} END)`;
export const captionJobLostCutoffs = (now: number): [string, string, string] => [
  new Date(now - CAPTION_JOB_LOST_MS).toISOString(),
  new Date(now - CAPTION_JOB_LOST_WAITING_MS).toISOString(),
  new Date(now - CAPTION_JOB_LOST_IN_LINE_MS).toISOString(),
];

export const CAPTION_JOB_KINDS = ['transcribe', 'translate'] as const;

/**
 * What a translate job reads (TA-20): the language's caption `draft` when it has one (it wins), else
 * its `published` track (an imported sidecar or an uploaded file), snapshotted when the job starts.
 */
export const CAPTION_TRANSLATION_SOURCES = ['draft', 'published'] as const;
export type CaptionTranslationSource = (typeof CAPTION_TRANSLATION_SOURCES)[number];
export type CaptionJobKind = (typeof CAPTION_JOB_KINDS)[number];

/** Who requests an automatic transcription or translation (no person; the platform pays). */
export const AUTO_CAPTIONS_REQUESTER = 'system:auto-captions';

/** Who requests a transcript for the kids check (kids-check.ts): no person; the platform pays. */
export const KIDS_CHECK_REQUESTER = 'system:kids-check';

/** The share of the caption budget only people's jobs may use (processor budget-order.ts, admin copy). */
export const CAPTION_PERSON_RESERVE_SHARE = 0.2;

/**
 * Who started a job, for the caption budget's queue (processor budget-order.ts) and the admin's view:
 * - `person`: someone asked for this one job in Studio (or an admin's Retry of such a job);
 * - `bulk`: one of a run a person started over several videos or a whole channel (bulk-transcribe.ts);
 * - `auto`: the admin's automatic captions (AUTO_CAPTIONS_REQUESTER);
 * - `import`: the admin importer's translations (wiki TOOLS-ADMIN TA-7), sent in bulk;
 * - `kids_check`: what is said in a video for kids, for the kids check alone (KidsTranscriptFile). It is never a
 *   draft or a track, nobody is told, and it starts no translation and no Short suggestions.
 * They spend the caption budget in three levels (captionJobRankSql): `person`, then `bulk` (creators
 * take turns), then `auto`, `import` and `kids_check`. The last level alone stops below the share kept for people
 * (CAPTION_PERSON_RESERVE_SHARE), so no backlog ever starves a job someone asked for.
 */
export const CAPTION_JOB_ORIGINS = ['person', 'bulk', 'auto', 'import', 'kids_check'] as const;
export type CaptionJobOrigin = (typeof CAPTION_JOB_ORIGINS)[number];

/**
 * SQL for a `caption_jobs` row's origin (`t` is the table's alias). Rows from before the column
 * (search migration 0175) have none: they are classified from what they recorded. The automatic
 * requester is `auto`; a waived translation is the importer's (an admin's Retry of a person's
 * translation is waived too and counts as imported, the rare exception). A bulk run's jobs are stored
 * as a person's with `bulk_run` set (search migration 0177), and the kids check's as automatic ones with
 * `kids_media` set (0182).
 */
export const captionJobOriginSql = (t: string): string =>
  `CASE WHEN ${t}.kids_media IS NOT NULL THEN 'kids_check' WHEN ${t}.bulk_run = 1 THEN 'bulk' ELSE COALESCE(${t}.origin, CASE WHEN ${t}.requested_by = '${AUTO_CAPTIONS_REQUESTER}' THEN 'auto' WHEN ${t}.kind = 'translate' AND ${t}.waived = 1 THEN 'import' ELSE 'person' END) END`;

/** The same classification as captionJobOriginSql, for a row already read. */
export function captionJobOriginOf(row: { origin?: string | null; bulkRun?: boolean | number | null; kidsMedia?: string | null; requestedBy: string; kind: CaptionJobKind | string; waived: boolean | number }): CaptionJobOrigin {
  if (typeof row.kidsMedia === 'string') return 'kids_check';
  if (Number(row.bulkRun ?? 0) === 1) return 'bulk';
  if (row.origin && (CAPTION_JOB_ORIGINS as readonly string[]).includes(row.origin)) return row.origin as CaptionJobOrigin;
  if (row.requestedBy === AUTO_CAPTIONS_REQUESTER) return 'auto';
  return row.kind === 'translate' && Number(row.waived) === 1 ? 'import' : 'person';
}

/** The Errors page item of a caption job that gave up. */
export const captionJobNeedsActionKey = (jobId: string): string => `caption-job:${jobId}`;
/** Its title. */
export const captionJobFailedTitle = (origin: CaptionJobOrigin | undefined): string => (origin === 'kids_check' ? 'Transcript for the kids check failed' : 'Caption job failed');

/** SQL: the queue's first key. 0 for a job a person started by itself, 1 for a person's bulk run, 2 for automatic and imported ones and the kids check's. */
export const captionJobRankSql = (t: string): string => `CASE ${captionJobOriginSql(t)} WHEN 'person' THEN 0 WHEN 'bulk' THEN 1 ELSE 2 END`;

export interface CaptionJob {
  id: string;
  videoId: string;
  channelId: string | null;
  /** Who pays (the tier holder; caption-minutes.ts) */
  subjectId: string;
  requestedBy: string;
  /** transcribe: speech to a source draft; translate: a source draft into another language (§5.7) */
  kind: CaptionJobKind;
  /** The draft's language: the language spoken (transcribe) or the target (translate) */
  language: string;
  /** translate: the source draft's language and the version translated (the creator's corrected text) */
  sourceLanguage: string | null;
  sourceVersion: number | null;
  /** translate: whether the source was the language's draft or its published track (TA-20); null for transcribe */
  source: CaptionTranslationSource | null;
  /** Kept for older apps: a run never replaces anything, it makes a version of its own */
  replace: boolean;
  /** The caption version this run makes (caption-versions.ts); null for the kids check and for older jobs */
  versionId?: string | null;
  /** translate: the version it translates */
  sourceVersionId?: string | null;
  /** `language` is a first guess until the first chunk's speech names it */
  detectLanguage?: true;
  provider: string;
  model: string;
  status: CaptionJobStatus;
  /** Chunks transcribed (or cue batches translated) so far, of `total` (Studio's "Transcribing: 3 of 7") */
  progress: { done: number; total: number } | null;
  minutesReserved: number;
  minutesCharged: number | null;
  /** Ready translations: how many lines were flagged in the new draft. */
  linesNeedingReview?: number;
  /** An admin's retry of a platform failure: nothing is charged */
  waived: boolean;
  /** Who started it (absent from older api-videos) */
  origin?: CaptionJobOrigin;
  error: CaptionJobError | null;
  /** What the job's model calls cost so far, in USD (search migration 0146; the processor reports each step) */
  costUsd?: number;
  /** How many times it ran (an admin's Retry adds one, and so does a lost job sent again) */
  attempts?: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** The videos admin's Captions jobs view (admin-api /admin/content/captions/jobs): its status tabs. */
export const ADMIN_CAPTION_JOB_FILTERS = ['active', 'waiting_budget', 'failed', 'ready', 'cancelled', 'all'] as const;
export type AdminCaptionJobFilter = (typeof ADMIN_CAPTION_JOB_FILTERS)[number];
export const ADMIN_CAPTION_JOBS_PAGE_MAX = 100;

/** One row of the admin's Captions jobs view. */
export interface AdminCaptionJob extends CaptionJob {
  /** From the search index when the video is listed there; null otherwise */
  videoTitle: string | null;
}

export interface AdminCaptionJobsPage {
  jobs: AdminCaptionJob[];
  nextCursor: string | null;
  /** Jobs per status (every status, from idx_caption_jobs_status) */
  counts: Partial<Record<CaptionJobStatus, number>>;
  /** Active jobs beyond the oldest of each video, language and kind */
  duplicates: number;
  /** Today's allowance in cents: the day's share of the monthly budget, or the whole month with no daily limit */
  dailyCapUsd: number;
  monthlyBudgetUsd: number;
  /** 1/n of the month per UTC day (Captions & translation › Budget); null = monthly cap only. Absent from older api-videos: 30 */
  dailyShare?: number | null;
  /** Today's caption spend (charged plus reserved), filled in by admin-api from the reports database */
  spentTodayUsd?: number | null;
  /** When waiting jobs may run again: next 00:00 UTC, or 00:00 UTC on the 1st of next month with no daily limit */
  resetsAt: string;
  /** Jobs waiting for the budget by kind and who started them (absent from older api-videos) */
  waitingByKind?: AdminCaptionWaitingGroup[];
}

/** MessageType.CaptionBudgetResume: wake sleeping caption jobs (processor captions/budget-resume.ts). */
export interface CaptionBudgetResumePayload {
  /** What made the budget larger: the caption settings, or the Errors page's Retry */
  reason: 'settings' | 'retry';
  /** 0 for the first page; the processor sends the next round itself while the budget lasts */
  round?: number;
  requestedAt: string;
  /** The caption_budget_resumes row the rounds write their counts to (a settings save); none for Retry */
  runId?: string;
}

/**
 * One wake of the waiting caption jobs (search caption_budget_resumes): what the admin's save notice
 * shows once the first round ran. `started` jobs were sent on; `stillWaiting` still wait for budget.
 */
export interface CaptionBudgetResumeRun {
  id: string;
  state: 'queued' | 'running' | 'done' | 'failed';
  /** Jobs waiting when the save asked for the wake */
  waiting: number;
  started: number;
  /** Null until the first round ran */
  stillWaiting: number | null;
  rounds: number;
  requestedAt: string;
  updatedAt: string;
}

/** Jobs in `waiting_budget` of one kind and origin. */
export interface AdminCaptionWaitingGroup {
  kind: CaptionJobKind;
  origin: CaptionJobOrigin;
  count: number;
}

/** Payload of MessageType.CaptionJob (videos queue). */
export interface CaptionJobPayload {
  jobId: string;
  videoId: string;
  language: string;
  /** Always true from an api-videos with versions: a processor from before them writes the draft, which becomes this version */
  replace: boolean;
  /** The version to write (absent: a job from before versions, which writes the language's draft) */
  versionId?: string;
  requestedBy: string;
  /** `review/…/manifest.json` or `captions-work/<jobId>/manifest.json` in the private media bucket */
  audioManifestKey: string;
  /** The first chunk this delivery transcribes (a long video takes several deliveries) */
  nextChunk: number;
  /** Whisper's initial prompt: the video title (and later the glossary) */
  prompt?: string;
  model: string;
  /** The day's speech-to-text budget when the job was queued (monthly / daily share), shared by all jobs */
  dailyBudgetUsd: number;
  /** The caption budget when the job was queued; the processor prefers the live settings (caption-settings.ts) */
  budget?: CaptionBudgetSpec;
  /**
   * The language is to be detected (automatic transcription with "auto-detect", or a bulk run with none chosen): the first chunk runs without a language, Whisper's
   * detected language becomes the job's (reported with the progress), and later chunks use it.
   */
  detectLanguage?: boolean;
  /** Already reported waiting for its budget turn, oldest videos first (processor only; see budget-order.ts) */
  budgetTurnWait?: boolean;
  /** When it last reported that (ms) */
  turnReportedAt?: number;
  /** Which run of the job this is (the row's `attempts`): api-videos refuses the reports of an older one (409 `job_superseded`). Absent: an older sender */
  run?: number;
  /** Go on from wherever the partial transcript is (a lost job sent again): without it, a message behind it is a duplicate */
  resume?: boolean;
  /** Who started the job (absent from older messages: the processor reads the row's) */
  origin?: CaptionJobOrigin;
  /** A `kids_check` job: which of the video's media its audio is from (editedMediaOf), written into its transcript */
  kidsMedia?: string;
  /** Set on the delayed message of a job sleeping until the budget's reset (processor budget-resume.ts): it runs only if still the job's sleeper */
  sleep?: string;
  requestedAt: string;
}

/** The private media prefix of a job's extracted audio and partial transcript; api-videos deletes it when the job ends. */
export const CAPTION_WORK_PREFIX = 'captions-work/';
export const captionWorkPrefix = (jobId: string) => `${CAPTION_WORK_PREFIX}${jobId}/`;
/** The job's partial transcript, so a retry or the next delivery resumes where it stopped. */
export const captionWorkTranscriptKey = (jobId: string) => `${captionWorkPrefix(jobId)}transcript.json`;
/** A translate job's copy of the published track it translates (TA-20), written when the job is sent. */
export const captionPublishedSourceKey = (jobId: string) => `${captionWorkPrefix(jobId)}published.vtt`;
/** That copy as source cues (Quran found), written once by the processor so every batch reads the same cues. */
export const captionSourceWorkKey = (jobId: string) => `${captionWorkPrefix(jobId)}source.json`;

/**
 * The Studio edit a video plays instead of its original: the edit's id, or '' for the video as it was uploaded (also
 * after going back to the original). The video keeps its id when its media is replaced, so whatever was heard in it is
 * only about the media it was heard in.
 */
export const editedMediaOf = (video: { studioMedia?: Pick<StudioMediaState, 'active'> | null } | null | undefined): string => {
  const active = video?.studioMedia?.active;
  return active && active !== 'original' ? active : '';
};

/**
 * What our speech-to-text heard in a video for kids, for the kids check alone (`kids_check` jobs). It is not a caption
 * draft: Studio, viewers, search and translations never read it, and it goes with the video's other caption files.
 * No cues: the whole video was listened to and nothing was said.
 */
export interface KidsTranscriptFile {
  v: 1;
  videoId: string;
  jobId: string;
  /** editedMediaOf the video when its audio was taken */
  media: string;
  language: string;
  cues: CaptionCue[];
  createdAt: string;
}
/**
 * In the subtitles bucket, one per video and media, so going back to an earlier edit needs no new transcript. Under the
 * video's own prefix: whatever deletes the video's caption files deletes these.
 */
export const kidsTranscriptKey = (videoId: string, media: string) => `${videoId}/kids-check/${media || 'original'}.json`;

/**
 * A kids check's job names its model with this in front, in its row and in its messages. A Worker from before the kids
 * check takes only a bare model name, so it refuses the job. It would write the transcript as the creator's draft.
 */
const KIDS_CHECK_MODEL_PREFIX = 'kids_check:';
export const kidsCheckJobModel = (model: string) => (model.startsWith(KIDS_CHECK_MODEL_PREFIX) ? model : `${KIDS_CHECK_MODEL_PREFIX}${model}`);
/** The model to run, whoever the job is for. */
export const captionJobModel = (model: string) => (model.startsWith(KIDS_CHECK_MODEL_PREFIX) ? model.slice(KIDS_CHECK_MODEL_PREFIX.length) : model);

/**
 * api-videos → media (TRANSCODE_QUEUE): extract a video's audio only, as 16 kHz
 * mono MP3 chunks of at most 10 minutes (the review format), from the kept R2
 * original or Bunny's source. The media worker writes the chunks and
 * `<out>manifest.json` (CaptionAudioManifest) to the private media bucket and
 * reports to api-videos `POST /internal/captions/jobs/:jobId/audio`.
 *
 * Any length: the audio is extracted a window of chunks at a time (CAPTION_AUDIO_WINDOW_CHUNKS), and
 * when a delivery's time is up the worker sends the job on from the next chunk (`fromChunk`), so a
 * retry redoes one window, never the whole video.
 */
export interface CaptionAudioJobMessage {
  kind: 'caption_audio';
  jobId: string;
  videoId: string;
  /** `captions-work/<jobId>/` */
  out: string;
  queuedAt: string;
  /** The first chunk this delivery extracts (absent: 0, the start) */
  fromChunk?: number;
  /** The source's length as the first delivery probed it (absent: probe it) */
  durationSeconds?: number;
  /** The Studio edit to listen to instead of the original upload (the kids check judges what plays) */
  studioSource?: StudioSourceChoice;
  /** Which run of the job this is (the row's `attempts`); the report says it back */
  run?: number;
}

/** Chunks one extraction pass writes: an hour of audio, read with a seek into the source. */
export const CAPTION_AUDIO_WINDOW_CHUNKS = 6;

export interface CaptionAudioManifest {
  jobId: string;
  videoId: string;
  durationMs: number;
  /** 16 kHz mono chunks of ≤ 10 minutes, in order */
  audio: Array<{ key: string; startMs: number; endMs: number }>;
  createdAt: string;
}

/**
 * The media worker's report (POST /internal/captions/jobs/:jobId/audio). `source`: the media it really read, as
 * editedMediaOf names it ('' = as uploaded). Absent: a worker that knows only the original.
 */
export type CaptionAudioReport = ({ ok: true; manifestKey: string } | { ok: false; error: string; retryable: boolean }) & { source?: string; run?: number };

const SAFE_JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_VIDEO_ID = /^[A-Za-z0-9_-]{1,80}$/;
const STUDIO_EXPORT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isCaptionAudioJobMessage(value: unknown): value is CaptionAudioJobMessage {
  const m = value as Partial<CaptionAudioJobMessage> | null;
  return (
    !!m &&
    m.kind === 'caption_audio' &&
    typeof m.jobId === 'string' &&
    SAFE_JOB_ID.test(m.jobId) &&
    typeof m.videoId === 'string' &&
    SAFE_VIDEO_ID.test(m.videoId) &&
    m.out === captionWorkPrefix(m.jobId) &&
    typeof m.queuedAt === 'string' &&
    (m.fromChunk === undefined || (Number.isSafeInteger(m.fromChunk) && m.fromChunk >= 0)) &&
    (m.run === undefined || (Number.isSafeInteger(m.run) && m.run >= 1)) &&
    (m.durationSeconds === undefined || (typeof m.durationSeconds === 'number' && Number.isFinite(m.durationSeconds) && m.durationSeconds > 0)) &&
    (m.studioSource === undefined || (typeof m.studioSource === 'string' && (m.studioSource === 'original' || STUDIO_EXPORT_ID.test(m.studioSource))))
  );
}

/** Phrases Whisper invents over silence or music; dropped when a whole segment is just one of them (§5.4). */
export const CAPTION_PHANTOM_PHRASES: readonly string[] = [
  'اشتركوا في القناة',
  'اشترك في القناة',
  'لا تنسوا الاشتراك في القناة',
  'شكرا للمشاهدة',
  'شكرا على المشاهدة',
  'ترجمة نانسي قنقر',
  'Thank you.',
  'Thanks for watching!',
  'Thank you for watching.',
  'Please subscribe.',
  'Subtitles by the Amara.org community',
];
