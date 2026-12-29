/**
 * On-demand transcription (AUN-CAPTIONS §5.1): MessageType.CaptionJob on the videos queue.
 *
 * api-videos owns the job (row, minutes, status); this consumer does the work and reports back
 * through `/internal/captions/jobs/:jobId/progress|finish`:
 *
 * 1. One delivery transcribes ONE audio chunk (≤ 10 minutes) with Whisper, appends it to the
 *    partial transcript in the private media bucket and sends the message on for the next chunk.
 *    A batch of ten messages thus stays well inside the consumer's time limit, and a retry resumes
 *    at the chunk that failed. The partial transcript is written only over the copy this delivery
 *    read (etag), so a duplicate delivery never forks the job into two chains.
 * 2. When the day's caption budget is spent the job waits (`waiting_budget`) quietly until the budget
 *    resets (00:00 UTC, spread over the hour after it; one wait is at most the queue's 12 h, so a job
 *    asks at most twice a day). The admin sees one notice a day with how many jobs wait
 *    (budget-notice.ts, hourly cron), never one per waiting attempt.
 * 3. The last delivery (nextChunk = chunks) drops Whisper's phantom phrases and loops, runs the
 *    Quran matcher (recitation becomes references to the official text, never ASR text) and writes
 *    the draft (origin `transcription`). Without a fresh copy of the Quran text it waits and retries.
 *    A job of the kids check (origin `kids_check`) writes its own file instead (KidsTranscriptFile), also when
 *    nothing was said: "listened to, no speech" is an answer there, not a failure.
 *
 * A 409/404 from api-videos means the job was cancelled, ended or erased: the work stops and its files go. With
 * `job_superseded` a newer run of the job is at work (a Retry, or a silent job sent again): only this message stops.
 * A message says which run it is of (`run`, the row's `attempts`), and every report repeats it. The last attempt
 * fails the job (api-videos refunds its minutes) and flags the admin with a Retry.
 */
import type { Logger } from '@al-ummah/logger';
import {
  captionJobFailedTitle,
  captionJobModel,
  captionJobNeedsActionKey,
  MessageType,
  captionWorkPrefix,
  captionWorkTranscriptKey,
  reportNeedsAction,
  type CaptionJobError,
  type CaptionJobPayload,
  type CaptionJobStatus,
  type D1Database,
  type ErrorReporterEnv,
  type ExecutionContextLike,
  type QuranIndex,
  type ReviewTranscriptFile,
  isCaptionVersionId,
} from '@al-ummah/shared-types';
import { isBudgetSpent, reserveBudget, settleBudget, type BudgetPeriod } from '../moderation/budget';
import { captionBudgetCap, captionBudgetTurn, captionTurnWaitSeconds, isTurnReportDue, recordCaptionJobSpend } from './budget-order';
import { liveBudget } from './budget-settings';
import { claimCaptionSleep, recordCaptionSleep } from './budget-resume';
import { neuronsFor } from '../moderation/pricing';
import { recordUsage } from '../moderation/usage';
import { reportJobCost } from './cost-report';
import { loadQuranIndex } from '../quran/review-matcher';
import { within } from '../review/progress';
import { ProviderError, assertRealAiAllowed, type AiRunner, type TranscriptSegment, type Usage } from '../review/provider';
import { filterTranscript } from '../speech/filter';
import { writeKidsTranscript, writeTranscriptDraft, type DraftBucket } from './draft';

export { collapseLoops, filterTranscript } from '../speech/filter';

export const CAPTIONS_FEATURE = 'captions';
/** The videos queue retries 3 times: the 4th attempt is the last. */
export const CAPTION_JOB_LAST_ATTEMPT = 4;
/** Cloudflare Queues' longest delivery delay (12 h). */
export const MAX_QUEUE_DELAY_SECONDS = 43_200;
/** Waiting jobs wake over this long after the budget resets, so they don't all call the model at once. */
export const BUDGET_RESET_SPREAD_SECONDS = 3600;
const DAY_MS = 86_400_000;

/**
 * How long a job waits for the caption budget (a UTC day, moderation/usage.ts utcDay; or the UTC
 * month when the admin chose no daily limit): until the next reset plus a random part of the
 * spread, capped at the queue's longest delay (a month-long wait re-checks every 12 hours).
 */
export function budgetWaitSeconds(now: number, random: () => number = Math.random, period: BudgetPeriod = 'day'): number {
  const d = new Date(now);
  const resetAt = period === 'month' ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) : (Math.floor(now / DAY_MS) + 1) * DAY_MS;
  const untilReset = Math.ceil((resetAt - now) / 1000);
  return Math.min(MAX_QUEUE_DELAY_SECONDS, untilReset + 60 + Math.floor(random() * BUDGET_RESET_SPREAD_SECONDS));
}
export const jobRetryDelaySeconds = (attempts: number) => Math.min(1800, 60 * 2 ** Math.max(0, attempts - 1));
export { captionJobNeedsActionKey };

interface MediaObject {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  etag?: string;
}
interface MediaBucket {
  list?(options: { prefix: string; cursor?: string }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
  delete?(keys: string | string[]): Promise<void>;
  get(key: string): Promise<MediaObject | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<unknown>;
}

export interface CaptionJobEnv extends ErrorReporterEnv {
  REPORTS_DB: D1Database;
  /** caption_settings: the live caption budget (budget-settings.ts) */
  SEARCH_DB?: D1Database;
  AI?: AiRunner;
  /** MEDIA_PRIVATE: review/ and captions-work/ audio, the partial transcript, the Quran copy */
  REVIEW_MEDIA?: MediaBucket;
  subtitles?: unknown;
  VIDEOS?: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  MESSAGE_QUEUE?: { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
  AI_GATEWAY_ID?: string;
  /** "fixture" (local stack, E2E): deterministic speech, never a model */
  CAPTION_PROVIDER?: string;
  REVIEW_PROVIDER?: string;
  NODE_ENV?: string;
  CI?: string;
  E2E_ENV?: string;
}

export interface CaptionJobQueueMessage {
  body: { id?: string; type?: number; payload?: unknown };
  attempts?: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
}

// ---------------------------------------------------------------------------
// Speech to text
// ---------------------------------------------------------------------------

/** What one chunk said; `language` is Whisper's detection when no language was given. */
export interface CaptionAsrResult {
  segments: TranscriptSegment[];
  language?: string;
}

export interface CaptionAsr {
  readonly provider: string;
  /** `language` undefined: Whisper detects it (automatic transcription's "auto-detect") */
  transcribe(audio: { base64: string; startMs: number; durationMs: number }, language: string | undefined, prompt: string | undefined, usage: Usage[]): Promise<CaptionAsrResult>;
}

/** One chunk (at most 10 minutes of audio), as in the video review */
const AUDIO_CALL_MS = 3 * 60_000;

const DETECTED_LANGUAGE = /^[a-z]{2,3}$/;

export class WhisperCaptionAsr implements CaptionAsr {
  readonly provider = 'workers-ai';
  constructor(
    private readonly ai: AiRunner,
    private readonly model: string,
    env: CaptionJobEnv,
    private readonly gatewayId = env.AI_GATEWAY_ID || undefined,
  ) {
    assertRealAiAllowed(env);
  }

  async transcribe(audio: { base64: string; startMs: number; durationMs: number }, language: string | undefined, prompt: string | undefined, usage: Usage[]): Promise<CaptionAsrResult> {
    let result: { segments?: Array<{ start?: number; end?: number; text?: string }>; text?: string; transcription_info?: { language?: string } };
    try {
      // VAD off: it deleted whole recitations in the AUN-CAPTIONS measurements; no conditioning on
      // the previous text: it limits runaway repetition (§5.3)
      result = (await within(this.ai.run(
        this.model,
        { audio: audio.base64, task: 'transcribe', vad_filter: false, condition_on_previous_text: false, ...(language ? { language } : {}), ...(prompt ? { initial_prompt: prompt } : {}) },
        this.gatewayId ? { gateway: { id: this.gatewayId } } : undefined,
      ), AUDIO_CALL_MS, 'transcription')) as typeof result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ProviderError(`${this.model}: ${message}`, !/invalid|too large|unsupported|400/i.test(message));
    }
    usage.push({ model: this.model, inputUnits: Math.ceil(audio.durationMs / 1000), outputUnits: 0 });
    const detected = typeof result?.transcription_info?.language === 'string' ? result.transcription_info.language.toLowerCase() : undefined;
    const lang = !language && detected && DETECTED_LANGUAGE.test(detected) ? { language: detected } : {};
    const segments = (result?.segments ?? []).filter((s) => typeof s.text === 'string' && s.text.trim());
    if (!segments.length && result?.text?.trim()) return { segments: [{ startMs: audio.startMs, endMs: audio.startMs + audio.durationMs, text: result.text.trim() }], ...lang };
    return { segments: segments.map((s) => ({ startMs: audio.startMs + Math.round((s.start ?? 0) * 1000), endMs: audio.startMs + Math.round((s.end ?? 0) * 1000), text: String(s.text).trim() })), ...lang };
  }
}

/** Deterministic speech for the local stack and E2E: a sentence and Al-Ikhlas per chunk. */
export class FixtureCaptionAsr implements CaptionAsr {
  readonly provider = 'fixture';
  async transcribe(audio: { base64: string; startMs: number; durationMs: number }, language: string | undefined, _prompt: string | undefined, usage: Usage[]): Promise<CaptionAsrResult> {
    usage.push({ model: 'fixture/transcribe', inputUnits: Math.ceil(audio.durationMs / 1000), outputUnits: 0 });
    const at = audio.startMs;
    return {
      segments: [
        { startMs: at, endMs: at + 3000, text: 'بسم الله نبدأ الدرس' },
        { startMs: at + 3000, endMs: at + 9000, text: 'قل هو الله احد الله الصمد لم يلد ولم يولد ولم يكن له كفوا احد' },
      ],
      ...(language ? {} : { language: 'ar' }),
    };
  }
}

export function asrFor(env: CaptionJobEnv, model: string): CaptionAsr {
  if (env.CAPTION_PROVIDER === 'fixture' || env.REVIEW_PROVIDER === 'fixture') return new FixtureCaptionAsr();
  if (!env.AI) throw new ProviderError('AI binding missing', false);
  return new WhisperCaptionAsr(env.AI, model, env);
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

const SAFE_JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_VIDEO_ID = /^[A-Za-z0-9_-]{1,80}$/;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;

export function isCaptionJobMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.CaptionJob;
}

export function isCaptionJobPayload(p: unknown): p is CaptionJobPayload {
  const x = p as Partial<CaptionJobPayload> | null;
  if (!x || typeof x.jobId !== 'string' || !SAFE_JOB_ID.test(x.jobId) || typeof x.videoId !== 'string' || !SAFE_VIDEO_ID.test(x.videoId)) return false;
  const key = x.audioManifestKey;
  // Only this video's review audio or this job's own extraction
  const keyOk =
    typeof key === 'string' &&
    !key.includes('..') &&
    key.endsWith('manifest.json') &&
    ((key.startsWith(`review/${x.videoId}/`) && key.split('/').length === 4) || key === `${captionWorkPrefix(x.jobId)}manifest.json`);
  return (
    keyOk &&
    typeof x.language === 'string' &&
    LANGUAGE.test(x.language) &&
    (x.versionId === undefined || isCaptionVersionId(x.versionId)) &&
    typeof x.replace === 'boolean' &&
    typeof x.requestedBy === 'string' &&
    Number.isInteger(x.nextChunk) &&
    (x.nextChunk as number) >= 0 &&
    typeof x.model === 'string' &&
    /^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(captionJobModel(x.model)) &&
    // All of what makes it the kids check's job, or none: half of it is a message an api-videos from before the kids
    // check built from one of those jobs (a rollback), and its transcript would become the creator's draft
    (x.origin === 'kids_check') === (x.model !== captionJobModel(x.model)) &&
    (x.origin === 'kids_check') === (typeof x.kidsMedia === 'string') &&
    typeof x.dailyBudgetUsd === 'number' &&
    x.dailyBudgetUsd >= 0 &&
    (x.prompt === undefined || typeof x.prompt === 'string') &&
    (x.detectLanguage === undefined || typeof x.detectLanguage === 'boolean')
  );
}

export function captionJobMessage(payload: CaptionJobPayload, now = Date.now()) {
  return { id: crypto.randomUUID(), type: MessageType.CaptionJob, payload, timestamp: now };
}

interface AudioManifest {
  durationMs?: number;
  audio: Array<{ key: string; startMs: number; endMs: number }>;
}
interface PartialTranscript {
  jobId: string;
  chunksDone: number;
  segments: TranscriptSegment[];
  /** The language Whisper detected on chunk 0 (auto-detect), which api-videos adopted */
  language?: string;
}

/** Retryable: the step may succeed later. */
export class JobRetryableError extends Error {}
/** The job was cancelled, ended or erased in api-videos, or a newer run of it is at work (`superseded`): stop quietly. */
export class JobStopped extends Error {
  constructor(message: string, readonly superseded = false) {
    super(message);
  }
}

/** The JobStopped of a 409 or 404 answer of api-videos. */
export async function jobStopped(res: Response): Promise<JobStopped> {
  if (res.status === 404) return new JobStopped('job gone');
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return body?.error === 'job_superseded' ? new JobStopped('a newer run of the job is at work', true) : new JobStopped('job no longer active');
}

async function secret(value: ErrorReporterEnv['INTERNAL_API_KEY']): Promise<string> {
  const v = value as string | { get(): Promise<string> } | undefined;
  return typeof v === 'string' ? v : ((await v?.get()) ?? '');
}

/** Reports a step; answers the job's status as api-videos has it now (`finish`). */
async function videos(env: Pick<CaptionJobEnv, 'VIDEOS'> & ErrorReporterEnv, p: Pick<CaptionJobPayload, 'jobId' | 'run'>, step: 'progress' | 'finish', body: Record<string, unknown>): Promise<string | undefined> {
  if (!env.VIDEOS) throw new JobRetryableError('VIDEOS service binding missing');
  const res = await env.VIDEOS.fetch(`https://videos.internal/internal/captions/jobs/${encodeURIComponent(p.jobId)}/${step}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify({ ...body, ...(p.run === undefined ? {} : { run: p.run }) }),
  });
  if (res.status === 409 || res.status === 404) throw await jobStopped(res);
  if (!res.ok) throw new JobRetryableError(`api-videos ${step} answered ${res.status}`);
  const answer = (await res.json().catch(() => null)) as { result?: { status?: string } } | null;
  return answer?.result?.status;
}

const progress = (env: CaptionJobEnv, p: Pick<CaptionJobPayload, 'jobId' | 'run'>, status: CaptionJobStatus, done?: number, total?: number, language?: string) =>
  videos(env, p, 'progress', { status, ...(done !== undefined ? { done } : {}), ...(total !== undefined ? { total } : {}), ...(language ? { language } : {}) });

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export interface CaptionJobDeps {
  asr?: CaptionAsr;
  quranIndex?: (env: CaptionJobEnv, now: number) => Promise<QuranIndex | null>;
  now?: () => number;
}

type StepOutcome =
  /** `nextChunk`: where the partial transcript is now; `language`: the detected language later deliveries use */
  | { status: 'next'; nextChunk: number; language?: string }
  /** `turn`: budget left, but older videos spend it first (budget-order.ts); `reported`: api-videos was told just now */
  | { status: 'waiting_budget'; nextChunk: number; delaySeconds: number; turn?: { reported: boolean } }
  | { status: 'stale' }
  | { status: 'ready'; cues: number; quran: number; minutes: number }
  | { status: 'failed'; error: CaptionJobError };

async function readJson<T>(bucket: MediaBucket, key: string): Promise<{ value: T; etag?: string } | null> {
  const object = await bucket.get(key);
  if (!object) return null;
  return { value: JSON.parse(await object.text()) as T, ...(object.etag ? { etag: object.etag } : {}) };
}

const withoutTurnWait = (p: CaptionJobPayload): CaptionJobPayload => {
  const rest = { ...p };
  delete rest.budgetTurnWait;
  delete rest.turnReportedAt;
  delete rest.sleep;
  delete rest.resume;
  return rest;
};

/** One delivery's step of the job. `redelivered`: the queue's retry of a delivery that failed. Throws to retry (JobStopped: stop). */
export async function runCaptionJobStep(env: CaptionJobEnv, p: CaptionJobPayload, deps: CaptionJobDeps, logger: Logger, redelivered = false): Promise<StepOutcome> {
  const media = env.REVIEW_MEDIA;
  const subtitles = env.subtitles as DraftBucket | undefined;
  if (!media || !subtitles) throw new JobRetryableError('buckets not bound');
  const now = deps.now?.() ?? Date.now();

  const manifest = (await readJson<AudioManifest>(media, p.audioManifestKey))?.value;
  if (!manifest) return { status: 'failed', error: 'audio_unavailable' };
  const chunks = (manifest.audio ?? []).filter((c) => typeof c.key === 'string' && c.key.startsWith(p.audioManifestKey.replace(/manifest\.json$/, '')));
  const audioMs = manifest.durationMs && manifest.durationMs > 0 ? manifest.durationMs : (chunks[chunks.length - 1]?.endMs ?? 0);
  const minutes = Math.max(1, Math.ceil(audioMs / 60_000));
  const forKids = p.origin === 'kids_check';
  const model = captionJobModel(p.model);
  const kidsTranscript = async (language: string, said: TranscriptSegment[], index: QuranIndex | null): Promise<StepOutcome> => {
    const file = { videoId: p.videoId, jobId: p.jobId, media: p.kidsMedia ?? '', language, segments: said as ReviewTranscriptFile['segments'] };
    return { status: 'ready', ...(await writeKidsTranscript(subtitles, index, file, new Date(now))), minutes };
  };
  if (!chunks.length) return forKids ? kidsTranscript(p.language, [], null) : { status: 'failed', error: 'no_speech' };

  const partialKey = captionWorkTranscriptKey(p.jobId);
  const partial = await readJson<PartialTranscript>(media, partialKey);
  const done = partial?.value.jobId === p.jobId ? partial.value.chunksDone : 0;
  // A duplicate of a delivery that already moved the job on. Not so for a retry: its first try kept the chunk, but may
  // have died before it sent the next message, and then nobody else goes on. When it had sent it, the two meet at the
  // partial transcript's conditional write and one of them stops there
  if (p.nextChunk < done && !redelivered && !p.resume) return { status: 'stale' };
  const segments = partial?.value.jobId === p.jobId ? partial.value.segments : [];
  // A language detected on chunk 0 wins over the payload (a redelivery may still carry the first guess)
  const language = (partial?.value.jobId === p.jobId ? partial.value.language : undefined) ?? p.language;

  if (done < chunks.length) {
    const chunk = chunks[done]!;
    const seconds = Math.max(1, Math.ceil((chunk.endMs - chunk.startMs) / 1000));
    const estimate = neuronsFor(model, seconds, 0);
    // The budget as the admin set it now; the payload's is the fallback (budget-settings.ts)
    const budget = await liveBudget(env, 'captions', { dailyBudgetUsd: p.dailyBudgetUsd, budget: p.budget }, now, logger);
    // Single jobs, then bulk runs, then the rest, while the budget lasts; automatic and imported jobs
    // stop below the share kept for people (budget-order.ts)
    const order = await captionBudgetTurn(env, p, budget.capNeurons, now, budget.period, logger);
    const cap = captionBudgetCap(budget.capNeurons, order.limited);
    if (!order.turn && !(await isBudgetSpent(env.REPORTS_DB, cap, now, CAPTIONS_FEATURE, budget.period))) {
      // The kids check's jobs say so every time
      const reported = forKids || isTurnReportDue(p, now);
      if (reported) await progress(env, p, 'waiting_budget', done, chunks.length);
      return { status: 'waiting_budget', nextChunk: done, delaySeconds: captionTurnWaitSeconds(), turn: { reported } };
    }
    const reserved = await reserveBudget(env.REPORTS_DB, cap, estimate, now, CAPTIONS_FEATURE, budget.period);
    if (reserved) await recordCaptionJobSpend(env.REPORTS_DB, p.jobId, estimate, now, logger);
    if (!reserved) {
      // Expected: the job waits for the reset. The admin's one notice a day comes from budget-notice.ts.
      await progress(env, p, 'waiting_budget', done, chunks.length);
      return { status: 'waiting_budget', nextChunk: done, delaySeconds: budgetWaitSeconds(now, Math.random, budget.period) };
    }
    try {
      await progress(env, p, 'transcribing', done, chunks.length);
    } catch (error) {
      // Nothing is spent: the reserved part goes back to the jobs that wait for it
      await settleBudget(env.REPORTS_DB, estimate, 0, now, CAPTIONS_FEATURE);
      throw error;
    }
    const usage: Usage[] = [];
    let heard: TranscriptSegment[];
    // Auto-detect: chunk 0 runs without a language and Whisper's answer becomes the job's
    const detect = p.detectLanguage === true && done === 0;
    let detected: string | undefined;
    try {
      const audio = await media.get(chunk.key);
      if (!audio) throw new ProviderError(`audio chunk missing: ${chunk.key}`, false);
      const asr = deps.asr ?? asrFor(env, model);
      const result = await asr.transcribe({ base64: toBase64(await audio.arrayBuffer()), startMs: chunk.startMs, durationMs: chunk.endMs - chunk.startMs }, detect ? undefined : language, p.prompt, usage);
      heard = result.segments;
      detected = detect ? result.language : undefined;
    } finally {
      let spent = 0;
      for (const u of usage) {
        if (u.model.startsWith('fixture/')) continue;
        spent += await recordUsage(env.REPORTS_DB, logger, { model: u.model, inputTokens: u.inputUnits, outputTokens: u.outputUnits, surface: 'captions', feature: CAPTIONS_FEATURE }, now);
      }
      await settleBudget(env.REPORTS_DB, estimate, spent, now, CAPTIONS_FEATURE);
      await reportJobCost(env, p.jobId, spent, logger);
    }
    if (detect) {
      if (detected) {
        // api-videos adopts it (200) or stops the job (409: e.g. a draft in that language exists)
        await progress(env, p, 'transcribing', done, chunks.length, detected);
        logger.info('[Captions] Language detected', { jobId: p.jobId, language: detected, guessed: p.language });
      } else {
        logger.info('[Captions] No language detected; keeping the job language', { jobId: p.jobId, language: p.language });
      }
    }
    const adopted = detected ?? (partial?.value.jobId === p.jobId ? partial.value.language : undefined);
    const next: PartialTranscript = { jobId: p.jobId, chunksDone: done + 1, segments: [...segments, ...heard], ...(adopted ? { language: adopted } : {}) };
    // Only over the copy this delivery read: a duplicate that lost the race stops here
    const written = await media.put(partialKey, JSON.stringify(next), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: partial?.etag ? { etagMatches: partial.etag } : { etagDoesNotMatch: '*' },
    });
    if (!written) return { status: 'stale' };
    return { status: 'next', nextChunk: done + 1, ...(adopted ? { language: adopted } : {}) };
  }

  // Every chunk is heard: the draft
  await progress(env, p, 'postprocessing', chunks.length, chunks.length);
  const cleaned = filterTranscript(segments);
  if (!cleaned.length) return forKids ? kidsTranscript(language, [], null) : { status: 'failed', error: 'no_speech' };
  // No fresh copy, no draft: recitation must never reach a draft as ASR text
  const index = await (deps.quranIndex ?? ((e, n) => loadQuranIndex(e.REVIEW_MEDIA, n)))(env, now);
  if (!index) throw new JobRetryableError('no fresh copy of the Quran text');
  if (forKids) return kidsTranscript(language, cleaned, index);
  const written = await writeTranscriptDraft(
    subtitles,
    index,
    {
      videoId: p.videoId,
      language,
      ...(p.versionId ? { versionId: p.versionId } : {}),
      replace: p.replace,
      requestedBy: p.requestedBy,
      origin: 'transcription',
      machine: { provider: deps.asr?.provider ?? (env.CAPTION_PROVIDER === 'fixture' || env.REVIEW_PROVIDER === 'fixture' ? 'fixture' : 'workers-ai'), model, jobId: p.jobId },
      segments: cleaned as ReviewTranscriptFile['segments'],
    },
    new Date(now),
  );
  if (written.status === 'draft_exists') return { status: 'failed', error: 'draft_exists' };
  return { status: 'ready', cues: written.cues, quran: written.quran, minutes };
}

/** A stopped job's audio and partial transcript (api-videos cannot see an erased job's work). */
async function clearWork(env: CaptionJobEnv, jobId: string): Promise<void> {
  const media = env.REVIEW_MEDIA;
  if (!media?.list || !media.delete) return;
  let cursor: string | undefined;
  do {
    const page = await media.list({ prefix: captionWorkPrefix(jobId), ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await media.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

function flagFailed(env: CaptionJobEnv, ctx: ExecutionContextLike | undefined, p: CaptionJobPayload, reason: string, attempts: number): void {
  reportNeedsAction('processor', env, ctx, {
    key: captionJobNeedsActionKey(p.jobId),
    source: 'queue',
    title: captionJobFailedTitle(p.origin),
    message: reason.slice(0, 500),
    itemType: 'video',
    itemId: p.videoId,
    retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: p.jobId } },
    retryLabel: 'Try again',
    extra: { jobId: p.jobId, language: p.language, attempts },
  });
}

/**
 * A message this processor cannot take (api-videos and this side disagree on its form): never dropped quietly. Its job
 * is failed when the message says which it is, and an admin sees it, with the job's own Retry.
 */
export async function refuseInvalidJob(message: CaptionJobQueueMessage, env: Pick<CaptionJobEnv, 'VIDEOS'> & ErrorReporterEnv & { REVIEW_MEDIA?: unknown }, ctx: ExecutionContextLike | undefined, logger: Logger, failure: Extract<CaptionJobError, 'transcription_failed' | 'translation_failed'>): Promise<void> {
  const x = (message.body?.payload ?? {}) as Partial<CaptionJobPayload>;
  const attempts = message.attempts ?? 1;
  const jobId = typeof x.jobId === 'string' && SAFE_JOB_ID.test(x.jobId) ? x.jobId : undefined;
  const videoId = typeof x.videoId === 'string' && SAFE_VIDEO_ID.test(x.videoId) ? x.videoId : undefined;
  logger.error('[Captions] Invalid caption job message', { id: message.body?.id, jobId, videoId, attempts });
  if (jobId) {
    try {
      // The old delayed message of a job that was woken since says nothing about the job
      const media = env.REVIEW_MEDIA as Parameters<typeof claimCaptionSleep>[0] | undefined;
      const stale = attempts === 1 && typeof x.sleep === 'string' && !!media && !(await claimCaptionSleep(media, jobId, x.sleep));
      if (stale || (await videos(env, { jobId, ...(Number.isInteger(x.run) ? { run: x.run } : {}) }, 'finish', { outcome: 'failed', error: failure })) === 'ready') {
        message.ack();
        return;
      }
    } catch (error) {
      // Cancelled, ended or sent again since: nobody waits for this message
      if (error instanceof JobStopped) {
        message.ack();
        return;
      }
      if (attempts < CAPTION_JOB_LAST_ATTEMPT) {
        message.retry({ delaySeconds: jobRetryDelaySeconds(attempts) });
        return;
      }
      logger.error('[Captions] Could not mark the invalid job failed', { jobId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  reportNeedsAction('processor', env, ctx, {
    key: jobId ? captionJobNeedsActionKey(jobId) : `caption-job-invalid:${message.body?.id ?? 'unknown'}`.slice(0, 160),
    source: 'queue',
    title: failure === 'translation_failed' ? 'Caption translation could not start' : 'Transcription could not start',
    message: 'The caption worker did not accept the request the videos API queued, so the job made no captions.',
    ...(videoId ? { itemType: 'video', itemId: videoId } : {}),
    ...(jobId ? { retry: { kind: 'service' as const, service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId } }, retryLabel: 'Try again' } : {}),
    extra: { ...(jobId ? { jobId } : {}), attempts },
  });
  message.ack();
}

export async function processCaptionJobMessages(messages: CaptionJobQueueMessage[], env: CaptionJobEnv, ctx: ExecutionContextLike | undefined, logger: Logger, deps: CaptionJobDeps = {}): Promise<void> {
  for (const message of messages) {
    const p = message.body?.payload;
    if (!isCaptionJobPayload(p)) {
      await refuseInvalidJob(message, env, ctx, logger, 'transcription_failed');
      continue;
    }
    const attempts = message.attempts ?? 1;
    const startedAt = Date.now();
    try {
      // A delayed message of a job that slept until the reset runs only if it is still the job's sleeper
      // (budget-resume.ts): a wake sent the job on, or it finished. Checked before any budget is reserved.
      if (p.sleep) {
        if (!env.REVIEW_MEDIA || !(await claimCaptionSleep(env.REVIEW_MEDIA, p.jobId, p.sleep))) {
          logger.info('[Captions] A woken or finished job\'s old delayed message; nothing to do', { jobId: p.jobId });
          message.ack();
          continue;
        }
      }
      const outcome = await runCaptionJobStep(env, p, deps, logger, attempts > 1);
      if (outcome.status === 'next') {
        if (!env.MESSAGE_QUEUE) throw new JobRetryableError('MESSAGE_QUEUE binding missing');
        await env.MESSAGE_QUEUE.send(captionJobMessage({ ...withoutTurnWait(p), nextChunk: outcome.nextChunk, ...(outcome.language ? { language: outcome.language, detectLanguage: false } : {}) }));
      } else if (outcome.status === 'waiting_budget') {
        if (!env.MESSAGE_QUEUE) throw new JobRetryableError('MESSAGE_QUEUE binding missing');
        // Asleep until the reset: recorded, so an admin's larger budget can wake it sooner (budget-resume.ts)
        const next = { ...withoutTurnWait(p), nextChunk: outcome.nextChunk };
        const reportedAt = outcome.turn?.reported ? (deps.now?.() ?? Date.now()) : p.turnReportedAt;
        const delayed = outcome.turn ? { ...next, budgetTurnWait: true, ...(reportedAt === undefined ? {} : { turnReportedAt: reportedAt }) } : env.REVIEW_MEDIA ? await recordCaptionSleep(env.REVIEW_MEDIA, MessageType.CaptionJob, next) : next;
        await env.MESSAGE_QUEUE.send(captionJobMessage(delayed), { delaySeconds: outcome.delaySeconds });
        if (outcome.turn) logger.info('[Captions] Older videos spend the caption budget first; the job waits its turn', { jobId: p.jobId, videoId: p.videoId, delaySeconds: outcome.delaySeconds });
        else logger.info('[Captions] Caption budget spent; the job waits for the reset', { jobId: p.jobId, videoId: p.videoId, delaySeconds: outcome.delaySeconds });
      } else if (outcome.status === 'ready') {
        await videos(env, p, 'finish', { outcome: 'ready', minutesUsed: outcome.minutes });
        logger.job({ job: 'caption-transcribe', outcome: 'ok', jobId: p.jobId, videoId: p.videoId, language: p.language, cues: outcome.cues, quran: outcome.quran, minutes: outcome.minutes, durationMs: Date.now() - startedAt });
      } else if (outcome.status === 'failed') {
        // The video's situation (no speech, a draft written meanwhile): Studio says what happened
        const status = await videos(env, p, 'finish', { outcome: 'failed', error: outcome.error });
        // Nobody sees the kids check's job in Studio: an admin does, and its Retry takes the audio again. A late message
        // of a job that is ready finds no audio either, and that is no failure
        if (p.origin === 'kids_check' && status !== 'ready') flagFailed(env, ctx, p, 'The audio to listen to is gone', attempts);
        logger.job({ job: 'caption-transcribe', outcome: 'refused', jobId: p.jobId, videoId: p.videoId, reason: outcome.error, durationMs: Date.now() - startedAt });
      }
      message.ack();
    } catch (error) {
      if (error instanceof JobStopped) {
        logger.info('[Captions] Caption job stopped', { jobId: p.jobId, reason: error.message });
        if (!error.superseded) await clearWork(env, p.jobId).catch((e) => logger.warn('[Captions] Could not delete a stopped job work', { jobId: p.jobId, error: e instanceof Error ? e.message : String(e) }));
        message.ack();
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const retryable = !(error instanceof ProviderError) || error.retryable;
      if (retryable && attempts < CAPTION_JOB_LAST_ATTEMPT) {
        logger.warn('[Captions] Caption job step failed; retrying', { jobId: p.jobId, attempts, reason });
        message.retry({ delaySeconds: jobRetryDelaySeconds(attempts) });
        continue;
      }
      logger.error('[Captions] Caption job gave up', { jobId: p.jobId, videoId: p.videoId, attempts, reason });
      try {
        if ((await videos(env, p, 'finish', { outcome: 'failed', error: 'transcription_failed' })) === 'ready') {
          message.ack();
          continue;
        }
      } catch (finishError) {
        if (finishError instanceof JobStopped) {
          message.ack();
          continue;
        }
        logger.error('[Captions] Could not mark the caption job failed', { jobId: p.jobId, error: finishError instanceof Error ? finishError.message : String(finishError) });
      }
      flagFailed(env, ctx, p, reason, attempts);
      message.ack();
    }
  }
}
