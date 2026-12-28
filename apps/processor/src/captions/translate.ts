/**
 * Transcript translation (AUN-CAPTIONS §5.7): MessageType.CaptionTranslate on the videos queue.
 *
 * api-videos owns the job (row, minutes, status); this consumer does the work and reports through
 * `/internal/captions/jobs/:jobId/progress|finish`, like transcription (job.ts):
 *
 * 1. The source is the creator's draft at the version the job was asked for (the draft, or the
 *    copy kept when that version was published). With no draft in that language (TA-20: captions
 *    imported or uploaded as a file) it is the copy of the published track api-videos made when it
 *    sent the job: its Quran markers become references again, and a track without any (a file) goes
 *    through the Quran matcher first, so recitation is found and kept out of the model. Those cues
 *    are written once (`captions-work/<jobId>/source.json`) so every batch reads the same ones.
 *    Quran segments become ⟦Qn⟧ tokens: Quran is never machine-translated.
 * 2. One delivery translates ONE batch of cues (≤ 6,000 characters, previous 3 cues as context),
 *    keeps it in the partial output (`captions-work/<jobId>/translation.json`, written only over the
 *    copy it read) and sends the message on. The answer is checked; a failed check retries the
 *    unresolved cues on the primary model, then on the fallback. Isolated failures are kept for review.
 * 3. Each batch reserves its cost from the day's caption budget (shared with transcription); when
 *    it is spent the job waits (`waiting_budget`) quietly without touching `ai_rate_minute` until
 *    the budget resets (job.ts budgetWaitSeconds); the admin sees one notice a day with the count
 *    (budget-notice.ts). Before reserving a Workers AI step it takes one slot in the minute's
 *    share of model calls (model-pace.ts, covering up to MAX_BATCH_MODEL_CALLS calls per step),
 *    so a bulk import never trips Workers AI's per-minute limit; DeepL skips this slot unless it
 *    falls back to Workers AI (taken lazily right before that call); a slot in a later minute
 *    re-queues the step for that minute. A rate-limit answer anyway (3021) waits with backoff
 *    and jitter (RATE_LIMIT_MAX_WAITS times) before the job fails and the admin is flagged.
 * 4. The last delivery writes the translated draft (kind `translation`, the source version, Quran
 *    spans as references). The creator reviews and publishes it in Studio.
 *
 * 409/404 from api-videos: the job was cancelled or erased, the work stops. The last attempt fails
 * the job (its minutes come back) and flags the admin with a Retry.
 */
import type { Logger } from '@al-ummah/logger';
import {
  isSubtitleLanguageTag,
  MessageType,
  TRANSLATE_CONTEXT_CUES,
  batchMaskedCues,
  captionCuesFromTranscript,
  captionCuesFromVtt,
  captionDraftKey,
  captionVersionKey,
  isCaptionVersionId,
  type CaptionVersionFile,
  captionPublishedSourceKey,
  captionSourceWorkKey,
  matchQuran,
  transcriptWords,
  captionDraftVersionKey,
  captionTranslateWorkKey,
  captionWorkPrefix,
  inspectTranslatedBatch,
  maskCues,
  reportNeedsAction,
  unmaskCue,
  validateCaptionCues,
  type CaptionDraft,
  type CaptionJobError,
  type CaptionJobStatus,
  type CaptionTranslatePayload,
  type D1Database,
  type ErrorReporterEnv,
  type ExecutionContextLike,
  type MaskedCue,
  type QuranIndex,
} from '@al-ummah/shared-types';
import { loadQuranIndex } from '../quran/review-matcher';
import { isBudgetSpent, reserveBudget, settleBudget } from '../moderation/budget';
import { neuronsFor } from '../moderation/pricing';
import { liveBudget } from './budget-settings';
import { captionBudgetCap, captionBudgetTurn, captionTurnWaitSeconds, isTurnReportDue, recordCaptionJobSpend } from './budget-order';
import { claimCaptionSleep, recordCaptionSleep } from './budget-resume';
import { recordUsage } from '../moderation/usage';
import { reportJobCost } from './cost-report';
import { ProviderError, type Usage } from '../review/provider';
import { CAPTIONS_FEATURE, CAPTION_JOB_LAST_ATTEMPT, JobStopped, jobStopped, budgetWaitSeconds, jobRetryDelaySeconds, captionJobNeedsActionKey } from './job';
import { takeModelSlot } from './model-pace';
import { DeeplError, flagDeeplFailure, translatorFor, withoutDeepl, type Translator, type TranslatorEnv } from './translator';

/** Workers AI steps caption translation starts per minute across all consumers (one slot covers a step of up to MAX_BATCH_MODEL_CALLS calls). */
export const CAPTION_TRANSLATE_STEPS_PER_MINUTE = 20;
export const CAPTION_TRANSLATE_PACE_SCOPE = 'caption-translate';
/** Rate-limit waits per batch before the job fails (about one to two hours in all). */
export const RATE_LIMIT_MAX_WAITS = 8;
/** Hard cap on total model calls in a single batch delivery (bounds latency and spend). */
export const MAX_BATCH_MODEL_CALLS = 8;
/** No call of a step starts after this long: eight slow ones would outlast the queue run */
export const TRANSLATE_STEP_MS = 5 * 60_000;
/** Minimum unresolved cues before a failed batch splits into smaller sub-batches / per-cue calls. */
const SPLIT_BATCH_MIN_CUES = 3;
/**
 * A translate step is a background queue job (model calls, the Quran matcher on a published
 * track, the draft write): its summary line warns only past this, not the 1.5 s request budget.
 */
export const CAPTION_TRANSLATE_SLOW_MS = 30_000;
/** Maximum queue attempts for quality-check failures so persistent failures never burn 4x budget. */
export const CAPTION_QUALITY_MAX_ATTEMPTS = 2;
/** Exponential backoff (1 min doubling, capped at 30 min) with jitter over its upper half. */
export function rateLimitBackoffSeconds(waits: number, random: () => number = Math.random): number {
  const ceiling = Math.min(1800, 60 * 2 ** Math.max(0, waits));
  return Math.ceil(ceiling / 2 + random() * (ceiling / 2));
}

interface StoredObject {
  text(): Promise<string>;
  etag?: string;
}
interface Bucket {
  get(key: string): Promise<StoredObject | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<unknown>;
  list?(options: { prefix: string; cursor?: string }): Promise<{ objects: Array<{ key: string }>; truncated: boolean; cursor?: string }>;
  delete?(keys: string | string[]): Promise<void>;
}

export interface CaptionTranslateEnv extends ErrorReporterEnv, TranslatorEnv {
  REPORTS_DB: D1Database;
  /** caption_settings: the live caption budget (budget-settings.ts) */
  SEARCH_DB?: D1Database;
  REVIEW_MEDIA?: Bucket;
  subtitles?: unknown;
  VIDEOS?: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  MESSAGE_QUEUE?: { send(message: unknown, options?: { delaySeconds?: number }): Promise<unknown> };
}

export interface CaptionTranslateQueueMessage {
  body: { id?: string; type?: number; payload?: unknown };
  attempts?: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
}

const SAFE_JOB_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_VIDEO_ID = /^[A-Za-z0-9_-]{1,80}$/;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/;
const MODEL = /^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i;

export const isCaptionTranslateMessage = (m: { body?: { type?: unknown } | null }) => m.body?.type === MessageType.CaptionTranslate;

export function isCaptionTranslatePayload(p: unknown): p is CaptionTranslatePayload {
  const x = p as Partial<CaptionTranslatePayload> | null;
  return (
    !!x &&
    typeof x.jobId === 'string' &&
    SAFE_JOB_ID.test(x.jobId) &&
    typeof x.videoId === 'string' &&
    SAFE_VIDEO_ID.test(x.videoId) &&
    typeof x.sourceLanguage === 'string' &&
    isSubtitleLanguageTag(x.sourceLanguage) &&
    typeof x.language === 'string' &&
    LANGUAGE.test(x.language) &&
    x.language !== x.sourceLanguage &&
    Number.isInteger(x.sourceVersion) &&
    (x.sourceVersion as number) >= 1 &&
    (x.source === undefined || x.source === 'draft' || x.source === 'published') &&
    Number.isInteger(x.nextBatch) &&
    (x.nextBatch as number) >= 0 &&
    (x.versionId === undefined || isCaptionVersionId(x.versionId)) &&
    (x.sourceVersionId === undefined || isCaptionVersionId(x.sourceVersionId)) &&
    typeof x.replace === 'boolean' &&
    typeof x.requestedBy === 'string' &&
    (x.provider === 'workers-ai' || x.provider === 'deepl') &&
    typeof x.model === 'string' &&
    (MODEL.test(x.model) || x.model === 'deepl-pro') &&
    typeof x.fallbackModel === 'string' &&
    MODEL.test(x.fallbackModel) &&
    typeof x.dailyBudgetUsd === 'number' &&
    x.dailyBudgetUsd >= 0 &&
    (x.rateLimitWaits === undefined || (Number.isInteger(x.rateLimitWaits) && x.rateLimitWaits >= 0 && x.rateLimitWaits <= RATE_LIMIT_MAX_WAITS))
  );
}

/** The payload with its rate-limit allowance reset (a new batch, or a wait for the budget). */
const withoutWaits = (p: CaptionTranslatePayload): CaptionTranslatePayload => {
  const rest = { ...p };
  delete rest.rateLimitWaits;
  delete rest.budgetTurnWait;
  delete rest.turnReportedAt;
  delete rest.sleep;
  return rest;
};

export const captionTranslateMessage = (payload: CaptionTranslatePayload, now = Date.now()) => ({ id: crypto.randomUUID(), type: MessageType.CaptionTranslate, payload, timestamp: now });

class Retryable extends Error {}

class TranslationQualityError extends ProviderError {}

async function secret(value: ErrorReporterEnv['INTERNAL_API_KEY']): Promise<string> {
  const v = value as string | { get(): Promise<string> } | undefined;
  return typeof v === 'string' ? v : ((await v?.get()) ?? '');
}

async function report(env: CaptionTranslateEnv, p: Pick<CaptionTranslatePayload, 'jobId' | 'run'>, step: 'progress' | 'finish', body: Record<string, unknown>): Promise<string | undefined> {
  if (!env.VIDEOS) throw new Retryable('VIDEOS service binding missing');
  const res = await env.VIDEOS.fetch(`https://videos.internal/internal/captions/jobs/${encodeURIComponent(p.jobId)}/${step}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY) },
    body: JSON.stringify({ ...body, ...(p.run === undefined ? {} : { run: p.run }) }),
  });
  if (res.status === 409 || res.status === 404) throw await jobStopped(res);
  if (!res.ok) throw new Retryable(`api-videos ${step} answered ${res.status}`);
  const answer = (await res.json().catch(() => null)) as { result?: { status?: string } } | null;
  return answer?.result?.status;
}

const progress = (env: CaptionTranslateEnv, p: Pick<CaptionTranslatePayload, 'jobId' | 'run'>, status: CaptionJobStatus, done?: number, total?: number) =>
  report(env, p, 'progress', { status, ...(done !== undefined ? { done } : {}), ...(total !== undefined ? { total } : {}) });

interface PartialOutput {
  jobId: string;
  batchesDone: number;
  texts: Record<string, string>;
  reviewCueIds?: string[];
  provider?: string;
  model?: string;
}

/** The source draft at the version the job translates; null when that version is gone. */
export async function readSource(subtitles: Bucket, p: Pick<CaptionTranslatePayload, 'videoId' | 'sourceLanguage' | 'sourceVersion'>): Promise<CaptionDraft | null> {
  const current = await subtitles.get(captionDraftKey(p.videoId, p.sourceLanguage));
  if (current) {
    const draft = JSON.parse(await current.text()) as CaptionDraft;
    if (draft.version === p.sourceVersion) return draft;
  }
  const kept = await subtitles.get(captionDraftVersionKey(p.videoId, p.sourceLanguage, p.sourceVersion));
  return kept ? (JSON.parse(await kept.text()) as CaptionDraft) : null;
}

/**
 * The cues of the published track the job translates (TA-20): the processor's own copy when an
 * earlier delivery made it, else the track api-videos copied, read once. A track with Quran markers
 * was published from a draft (its spans were already found and reviewed); one without any is a file,
 * so the Quran matcher runs over it and what it finds becomes references (suggestions the creator
 * confirms). No fresh Quran copy: Retryable, never a translation of recitation. Null when the copy is gone.
 */
export async function readPublishedSource(
  media: Bucket,
  p: Pick<CaptionTranslatePayload, 'jobId' | 'videoId' | 'sourceLanguage' | 'sourceVersion' | 'requestedBy'>,
  quranIndex: () => Promise<QuranIndex | null>,
  now: number,
): Promise<CaptionDraft | null> {
  const workKey = captionSourceWorkKey(p.jobId);
  const made = await media.get(workKey);
  if (made) return JSON.parse(await made.text()) as CaptionDraft;
  const copy = await media.get(captionPublishedSourceKey(p.jobId));
  if (!copy) return null;
  let cues = captionCuesFromVtt(await copy.text());
  if (!cues.length) return null;
  if (!cues.some((c) => c.segments.some((s) => s.type === 'quran'))) {
    const index = await quranIndex();
    if (!index) throw new Retryable('no fresh copy of the Quran text');
    const segments = cues.map((c) => ({ startMs: c.startMs, endMs: c.endMs, text: c.segments.map((s) => (s.type === 'speech' ? s.text : '')).join(' ').trim() }));
    cues = captionCuesFromTranscript(segments, matchQuran(index, transcriptWords(segments)));
  }
  const checked = validateCaptionCues(cues);
  if (!checked.ok) throw new ProviderError(`published source failed validation: ${(checked as Extract<typeof checked, { ok: false }>).error}`, false);
  const at = new Date(now).toISOString();
  const draft: CaptionDraft = {
    v: 1,
    videoId: p.videoId,
    language: p.sourceLanguage,
    version: p.sourceVersion,
    kind: 'source',
    origin: 'transcription',
    edited: true,
    cues: (checked as Extract<typeof checked, { ok: true }>).cues,
    createdAt: at,
    updatedAt: at,
    updatedBy: p.requestedBy,
  };
  // Written only when absent: a parallel delivery's cues win, and both then read those
  const written = await media.put(workKey, JSON.stringify(draft), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagDoesNotMatch: '*' } });
  if (written) return draft;
  const winner = await media.get(workKey);
  return winner ? (JSON.parse(await winner.text()) as CaptionDraft) : draft;
}

export interface TranslateDeps {
  translator?: Translator;
  fallbackTranslator?: Translator;
  now?: () => number;
  /** The Quran matcher's index (tests); default: the fresh copy in the private media bucket */
  quranIndex?: () => Promise<QuranIndex | null>;
  /** Model steps per minute (tests); default CAPTION_TRANSLATE_STEPS_PER_MINUTE */
  stepsPerMinute?: number;
}

type Outcome =
  | { status: 'next'; nextBatch: number }
  /** `turn`: budget left, but older videos spend it first (budget-order.ts) */
  | { status: 'waiting_budget'; delaySeconds: number; turn?: { reported: boolean } }
  | { status: 'paced'; delaySeconds: number }
  | { status: 'stale' }
  | { status: 'ready'; cues: number; linesNeedingReview: number }
  | { status: 'failed'; error: CaptionJobError };

/** Rough tokens of a batch (input: prompt + text + context; output: the text again). */
const estimateTokens = (chars: number) => ({ input: Math.ceil(chars / 2) + 700, output: Math.ceil(chars / 1.5) + 200 });

function usageNeurons(usage: readonly Usage[]): number {
  let total = 0;
  for (const u of usage) {
    if (u.model.startsWith('fixture/')) continue;
    total += neuronsFor(u.model, u.inputUnits, u.outputUnits);
  }
  return total;
}

function splitIntoChunks<T>(items: T[], maxChunks: number): T[][] {
  const count = Math.max(1, Math.min(items.length, maxChunks));
  const size = Math.ceil(items.length / count);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Immediate preceding cues for a sub-batch or single cue inside `batch.items`. */
function contextForChunk(batch: ReturnType<typeof batchMaskedCues>[number], chunk: MaskedCue[]): MaskedCue[] {
  const first = chunk[0];
  if (!first) return batch.context;
  const at = batch.items.findIndex((item) => item.id === first.id);
  if (at <= 0) return batch.context;
  return [...batch.context, ...batch.items.slice(0, at)].slice(-TRANSLATE_CONTEXT_CUES);
}

/**
 * Translates one batch, keeping validated cues across retries and falling back to smaller
 * sub-batches or per-cue calls without re-sending already-validated cues (§5.7).
 * Strictly bounded by MAX_BATCH_MODEL_CALLS and stepNeuronCap so a failing check never burns
 * unbounded budget. Keeps the closest length-only answer for review if no attempt passes.
 */
async function translateBatch(
  env: CaptionTranslateEnv,
  p: CaptionTranslatePayload,
  batch: ReturnType<typeof batchMaskedCues>[number],
  initialPending: MaskedCue[],
  translator: Translator,
  usage: Usage[],
  logger: Logger,
  cueIndexes: Map<string, number>,
  stepNeuronCap: number,
  takeSlot: () => Promise<{ ok: true } | { ok: false; delaySeconds: number }>,
  fallbackTranslator: Translator | undefined,
  /** Cues that passed their check, filled as they pass: the caller keeps them even when a later call throws. */
  validatedTexts: Map<string, string>,
  ctx?: ExecutionContextLike,
): Promise<{
  texts: Map<string, string>;
  validatedTexts: Map<string, string>;
  model: string;
  provider: string;
  reviewCueIds: string[];
  pacedDelaySeconds?: number;
}> {
  const prompt = { ...(p.context?.title ? { title: p.context.title } : {}), ...(p.context?.channel ? { channel: p.context.channel } : {}) };
  let pending = initialPending;
  // Cues that failed a check at least once, and their latest failure: one summary line per batch
  const failedOnce = new Map<string, { reason: string; srcLen: number; outLen: number | null; ratio: number | null }>();
  // Failed cue checks per reason, over every call of the batch
  const reasons: Record<string, number> = {};
  const best = new Map<string, { text: string; distance: number }>();
  let usedProvider = translator.provider;
  let lastModel = p.model;
  let calls = 0;
  // DeepL refused or failed (wrong key, characters used up, outage): flagged once, the rest goes to Workers AI
  let deeplDown = false;
  const startedAt = Date.now();

  const canCallMore = () => calls < MAX_BATCH_MODEL_CALLS && usageNeurons(usage) < stepNeuronCap;

  const runChunk = async (
    provider: Translator,
    model: string,
    chunk: MaskedCue[],
    retry: boolean,
  ): Promise<{ pending: MaskedCue[]; pacedDelaySeconds?: number }> => {
    // The cues that passed are kept; the queue's retry takes the rest
    if (Date.now() - startedAt >= TRANSLATE_STEP_MS) throw new ProviderError('translation: the step used up its time', true);
    if (provider.provider === 'workers-ai') {
      const slot = await takeSlot();
      if (!slot.ok) return { pending: chunk, pacedDelaySeconds: slot.delaySeconds };
    }
    if (deeplDown && provider.provider === 'deepl') return { pending: chunk };
    calls++;
    lastModel = model;
    usedProvider = provider.provider;
    let answer: unknown[] | null;
    try {
      answer = await provider.translate({ items: chunk, context: contextForChunk(batch, chunk), retry }, p.sourceLanguage, p.language, prompt, model, usage);
    } catch (error) {
      if (!(error instanceof DeeplError)) throw error;
      flagDeeplFailure(env, ctx, logger, error, { jobId: p.jobId });
      deeplDown = true;
      return { pending: chunk };
    }
    const checked = inspectTranslatedBatch(chunk, answer, p.language, p.sourceLanguage);
    for (const [id, text] of checked.texts) validatedTexts.set(id, text);
    for (const [id, { reason, srcLen, outLen, ratio, lengthOnly }] of checked.failures) {
      // Each call's failures are detail; the batch's outcome is the one summary line below
      logger.debug('[Captions] Translated cue failed its check', {
        jobId: p.jobId, model, retry, reason, pendingCues: checked.pending.length, cueIndex: cueIndexes.get(id), srcLen, outLen, ratio,
      });
      failedOnce.set(id, { reason, srcLen, outLen, ratio });
      reasons[reason] = (reasons[reason] ?? 0) + 1;
      if (lengthOnly && lengthOnly.distance < (best.get(id)?.distance ?? Infinity)) best.set(id, lengthOnly);
    }
    return { pending: checked.pending };
  };

  /**
   * One line per batch whose cues failed a check: how many of the batch's cues passed first time,
   * how many a retry fixed, and how many are kept for the creator's review. Warn only when cues
   * are kept for review; a batch the retries fixed is routine.
   */
  const summarise = (keptForReview: MaskedCue[]) => {
    if (!failedOnce.size) return;
    const kept = keptForReview.map(({ id }) => id);
    const sample = failedOnce.get(kept[0] ?? [...failedOnce.keys()][0]!)!;
    const summary = {
      jobId: p.jobId,
      model: p.model,
      fallbackModel: p.fallbackModel,
      cues: initialPending.length,
      passedFirstTime: initialPending.length - failedOnce.size,
      fixedByRetry: failedOnce.size - kept.length,
      keptForReview: kept.length,
      reasons,
      calls,
      firstCueIndex: cueIndexes.get(kept[0] ?? [...failedOnce.keys()][0]!),
      srcLen: sample.srcLen,
      outLen: sample.outLen,
      ratio: sample.ratio,
    };
    if (kept.length) logger.warn('[Captions] Translated cues kept for review after failing their check', summary);
    else logger.info('[Captions] Translated cues passed their check on retry', summary);
  };

  // Pass 1: primary model on all pending cues (fast happy path: 1 call).
  const pass1 = await runChunk(translator, p.model, pending, false);
  if (pass1.pacedDelaySeconds !== undefined) {
    return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [], pacedDelaySeconds: pass1.pacedDelaySeconds };
  }
  pending = pass1.pending;
  if (!pending.length) return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [] };

  const shouldSplit = pending.length >= SPLIT_BATCH_MIN_CUES;

  // Pass 2: primary retry on unresolved cues only, split in halves when the rejected set is large.
  // Skipped when DeepL is down: Workers AI takes the whole batch in pass 3.
  if (canCallMore() && !deeplDown) {
    const primaryChunks = shouldSplit ? splitIntoChunks(pending, 2) : [pending];
    const nextPending: MaskedCue[] = [];
    for (let i = 0; i < primaryChunks.length; i++) {
      const chunk = primaryChunks[i]!;
      if (!canCallMore()) {
        nextPending.push(...primaryChunks.slice(i).flat());
        break;
      }
      const res = await runChunk(translator, p.model, chunk, true);
      if (res.pacedDelaySeconds !== undefined) {
        return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [], pacedDelaySeconds: res.pacedDelaySeconds };
      }
      nextPending.push(...res.pending);
    }
    pending = nextPending;
    if (!pending.length) {
      summarise([]);
      return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [] };
    }
  }

  // Pass 3: fallback model on still-unresolved cues, splitting further (down to per-cue when few
  // cues remain) within the remaining call and neuron caps.
  if (canCallMore()) {
    // DeepL falls back to Workers AI only if cues still need translation (slot taken lazily inside runChunk).
    const fallbackProvider = translator.provider === 'deepl' ? (fallbackTranslator ?? (await translatorFor(withoutDeepl(env), 'workers-ai'))) : translator;
    const remainingCalls = Math.max(1, MAX_BATCH_MODEL_CALLS - calls);
    const fallbackChunks = shouldSplit && !deeplDown ? splitIntoChunks(pending, remainingCalls) : [pending];
    const nextPending: MaskedCue[] = [];
    for (let i = 0; i < fallbackChunks.length; i++) {
      const chunk = fallbackChunks[i]!;
      if (!canCallMore()) {
        nextPending.push(...fallbackChunks.slice(i).flat());
        break;
      }
      const res = await runChunk(fallbackProvider, p.fallbackModel, chunk, true);
      if (res.pacedDelaySeconds !== undefined) {
        return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [], pacedDelaySeconds: res.pacedDelaySeconds };
      }
      nextPending.push(...res.pending);
    }
    pending = nextPending;
    if (!pending.length) {
      summarise([]);
      return { texts: new Map(validatedTexts), validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: [] };
    }
  }

  summarise(pending);
  const texts = new Map(validatedTexts);
  for (const { id } of pending) {
    const candidate = best.get(id);
    if (candidate) texts.set(id, candidate.text);
  }
  return { texts, validatedTexts, model: lastModel, provider: usedProvider, reviewCueIds: pending.map(({ id }) => id) };
}

/** One delivery's step. Throws to retry (Stopped: stop). */
export async function runTranslateStep(env: CaptionTranslateEnv, p: CaptionTranslatePayload, deps: TranslateDeps, logger: Logger, ctx?: ExecutionContextLike): Promise<Outcome> {
  const media = env.REVIEW_MEDIA;
  const subtitles = env.subtitles as Bucket | undefined;
  if (!media || !subtitles) throw new Retryable('buckets not bound');
  const now = deps.now?.() ?? Date.now();

  const workKey = captionTranslateWorkKey(p.jobId);
  const stored = await media.get(workKey);
  const partial: PartialOutput | null = stored ? (JSON.parse(await stored.text()) as PartialOutput) : null;
  const done = partial?.jobId === p.jobId ? partial.batchesDone : 0;
  // The write may have succeeded just before sending the continuation failed.
  if (p.nextBatch < done) return { status: 'next', nextBatch: done };
  if (p.nextBatch > done) return { status: 'stale' };
  const texts = partial?.jobId === p.jobId ? partial.texts : {};
  const reviewCueIds = new Set(partial?.jobId === p.jobId ? partial.reviewCueIds : undefined);

  const published = p.source === 'published';
  const source = published
    ? await readPublishedSource(media, p, deps.quranIndex ?? (() => loadQuranIndex(env.REVIEW_MEDIA, now)), now)
    : await readSource(subtitles, p);
  if (!source) return { status: 'failed', error: published ? 'source_missing' : 'source_changed' };
  const { masked } = maskCues(source.cues);
  const batches = batchMaskedCues(masked);

  if (done < batches.length) {
    const batch = batches[done]!;
    const pendingItems = batch.items.filter((item) => !Object.hasOwn(texts, item.id));
    if (!pendingItems.length) {
      const next: PartialOutput = {
        jobId: p.jobId,
        batchesDone: done + 1,
        texts,
        reviewCueIds: [...reviewCueIds],
        provider: partial?.provider ?? p.provider,
        model: partial?.model ?? p.model,
      };
      const written = await media.put(workKey, JSON.stringify(next), {
        httpMetadata: { contentType: 'application/json' },
        onlyIf: stored?.etag ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' },
      });
      if (!written) return { status: 'stale' };
      return { status: 'next', nextBatch: next.batchesDone };
    }
    const chars = pendingItems.reduce((n, i) => n + i.text.length, 0) + batch.context.reduce((n, i) => n + i.text.length, 0);
    const tok = estimateTokens(chars);
    const primaryCost = p.provider === 'deepl' ? neuronsFor('deepl-pro', chars, 0) : neuronsFor(p.model, tok.input, tok.output);
    const fallbackCost = neuronsFor(p.fallbackModel, tok.input, tok.output);
    const estimate = Math.max(primaryCost * 2, primaryCost + fallbackCost);
    // The budget as the admin set it now; the payload's is the fallback (budget-settings.ts)
    const budget = await liveBudget(env, 'captions', { dailyBudgetUsd: p.dailyBudgetUsd, budget: p.budget }, now, logger);
    // Single jobs, then bulk runs, then the rest, while the budget lasts; automatic and imported jobs
    // stop below the share kept for people (budget-order.ts)
    const order = await captionBudgetTurn(env, p, budget.capNeurons, now, budget.period, logger);
    const cap = captionBudgetCap(budget.capNeurons, order.limited);
    if (await isBudgetSpent(env.REPORTS_DB, cap, now, CAPTIONS_FEATURE, budget.period)) {
      // Budget already spent (for automatic and imported jobs: all but the people's share): straight to waiting_budget
      // without taking a model pace slot
      await progress(env, p, 'waiting_budget', done, batches.length);
      return { status: 'waiting_budget', delaySeconds: budgetWaitSeconds(now, Math.random, budget.period) };
    }
    if (!order.turn) {
      const reported = isTurnReportDue(p, now);
      if (reported) await progress(env, p, 'waiting_budget', done, batches.length);
      return { status: 'waiting_budget', delaySeconds: captionTurnWaitSeconds(), turn: { reported } };
    }
    let workersAiSlotTaken = false;
    const ensureWorkersAiSlot = async (): Promise<{ ok: true } | { ok: false; delaySeconds: number }> => {
      if (workersAiSlotTaken) return { ok: true };
      const slot = await takeModelSlot(env.REPORTS_DB, CAPTION_TRANSLATE_PACE_SCOPE, deps.stepsPerMinute ?? CAPTION_TRANSLATE_STEPS_PER_MINUTE, now, logger);
      if (!slot.ok) return slot;
      workersAiSlotTaken = true;
      return { ok: true };
    };
    if (p.provider === 'workers-ai') {
      const slot = await ensureWorkersAiSlot();
      if (!slot.ok) return { status: 'paced', delaySeconds: slot.delaySeconds };
    }
    if (!(await reserveBudget(env.REPORTS_DB, cap, estimate, now, CAPTIONS_FEATURE, budget.period))) {
      // Expected: the job waits for the reset. The admin's one notice a day comes from budget-notice.ts.
      await progress(env, p, 'waiting_budget', done, batches.length);
      return { status: 'waiting_budget', delaySeconds: budgetWaitSeconds(now, Math.random, budget.period) };
    }
    await recordCaptionJobSpend(env.REPORTS_DB, p.jobId, estimate, now, logger);
    try {
      await progress(env, p, 'translating', done, batches.length);
    } catch (error) {
      // Nothing is spent: the reserved part goes back to the jobs that wait for it
      await settleBudget(env.REPORTS_DB, estimate, 0, now, CAPTIONS_FEATURE);
      throw error;
    }
    const usage: Usage[] = [];
    const validated = new Map<string, string>();
    // Cues that passed are kept even when a later call of this step fails (a rate limit, an error
    // of the fallback model): the retry then pays only for the cues still missing.
    const saveValidated = async (by?: { provider: string; model: string }) => {
      if (validated.size === 0) return;
      const saved: PartialOutput = {
        jobId: p.jobId,
        batchesDone: done,
        texts: { ...texts, ...Object.fromEntries(validated) },
        reviewCueIds: [...reviewCueIds],
        provider: by?.provider ?? partial?.provider ?? p.provider,
        model: by?.model ?? partial?.model ?? p.model,
      };
      await media.put(workKey, JSON.stringify(saved), {
        httpMetadata: { contentType: 'application/json' },
        onlyIf: stored?.etag ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' },
      }).catch(() => undefined);
    };
    let result: Awaited<ReturnType<typeof translateBatch>>;
    try {
      const cueIndexes = new Map(source.cues.map((cue, index) => [cue.id, index]));
      result = await translateBatch(
        env,
        p,
        batch,
        pendingItems,
        deps.translator ?? (await translatorFor(env, p.provider)),
        usage,
        logger,
        cueIndexes,
        estimate,
        ensureWorkersAiSlot,
        deps.fallbackTranslator,
        validated,
        ctx,
      );
    } catch (error) {
      await saveValidated();
      throw error;
    } finally {
      let spent = 0;
      for (const u of usage) {
        if (u.model.startsWith('fixture/')) continue;
        spent += await recordUsage(env.REPORTS_DB, logger, { model: u.model, inputTokens: u.inputUnits, outputTokens: u.outputUnits, surface: 'caption-translate', feature: CAPTIONS_FEATURE }, now);
      }
      await settleBudget(env.REPORTS_DB, estimate, spent, now, CAPTIONS_FEATURE);
      await reportJobCost(env, p.jobId, spent, logger);
    }
    if (result.pacedDelaySeconds !== undefined) {
      // Save cues already translated (e.g. by DeepL before Workers AI fallback was paced) so the retry skips them.
      await saveValidated(result);
      return { status: 'paced', delaySeconds: result.pacedDelaySeconds };
    }
    const combinedReviewCueIds = new Set(reviewCueIds);
    for (const id of result.reviewCueIds) combinedReviewCueIds.add(id);
    // Allow isolated failures even on short tracks. For longer tracks, a fifth of the speech
    // cues is the limit. Quran-only cues bypass translation and do not dilute that share.
    const reviewLimit = Math.max(1, Math.min(3, Math.floor(masked.length / 2)), Math.floor(masked.length / 5));
    if (combinedReviewCueIds.size > reviewLimit) {
      // Save already-validated cues from this batch so a queue retry only translates the remaining
      // unresolved cues instead of re-spending the whole batch.
      await saveValidated(result);
      throw new TranslationQualityError(`translation failed its checks for ${combinedReviewCueIds.size} of ${masked.length} speech cues (limit ${reviewLimit})`, true);
    }
    const next: PartialOutput = {
      jobId: p.jobId,
      batchesDone: done + 1,
      texts: { ...texts, ...Object.fromEntries(result.texts) },
      reviewCueIds: [...combinedReviewCueIds],
      provider: result.provider,
      model: result.model,
    };
    const written = await media.put(workKey, JSON.stringify(next), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: stored?.etag ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' },
    });
    if (!written) return { status: 'stale' };
    return { status: 'next', nextBatch: next.batchesDone };
  }

  // Every batch is processed: build the draft, keeping untranslated speech where necessary.
  await progress(env, p, 'postprocessing', batches.length, batches.length);
  const byId = new Map(masked.map((m) => [m.id, m]));
  const translatedById = new Map(Object.entries(texts));
  const cues = source.cues.map((cue) => {
    const translated = unmaskCue(cue, byId.get(cue.id), translatedById.get(cue.id));
    return reviewCueIds.has(cue.id) ? { ...translated, translationNeedsReview: true } : translated;
  });
  const checked = validateCaptionCues(cues);
  if (!checked.ok) throw new ProviderError(`translated draft failed validation: ${(checked as Extract<typeof checked, { ok: false }>).error}`, false);
  const at = new Date(now).toISOString();
  const draft: CaptionDraft = {
    v: 1,
    videoId: p.videoId,
    language: p.language,
    version: 1,
    kind: 'translation',
    sourceLanguage: p.sourceLanguage,
    // From a published track of before versions there is no source draft version to compare with (TA-20)
    ...(p.sourceVersionId ? { sourceVersionId: p.sourceVersionId, sourceVersion: p.sourceVersion } : published ? { sourceTrack: 'published' as const } : { sourceVersion: p.sourceVersion }),
    origin: 'translation',
    edited: false,
    machine: { provider: partial?.provider ?? p.provider, model: partial?.model ?? p.model, jobId: p.jobId },
    cues: (checked as Extract<typeof checked, { ok: true }>).cues,
    createdAt: at,
    updatedAt: at,
    updatedBy: p.requestedBy,
  };
  if (p.versionId) {
    // The run's own version: nothing else is touched. An earlier delivery's stays, the creator may have changed it since
    await subtitles.put(captionVersionKey(p.videoId, p.language, p.versionId), JSON.stringify({ ...draft, updatedBy: '', versionId: p.versionId } satisfies CaptionVersionFile), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    return { status: 'ready', cues: draft.cues.length, linesNeedingReview: reviewCueIds.size };
  }
  const key = captionDraftKey(p.videoId, p.language);
  const existing = await subtitles.get(key);
  const previous = existing ? (JSON.parse(await existing.text()) as CaptionDraft) : null;
  if (previous?.machine?.jobId !== p.jobId) {
    if (previous && !p.replace) return { status: 'failed', error: 'draft_exists' };
    if (previous) draft.version = (previous.version ?? 0) + 1;
    const written = await subtitles.put(key, JSON.stringify(draft), {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: existing?.etag ? { etagMatches: existing.etag } : { etagDoesNotMatch: '*' },
    });
    if (!written) throw new Retryable('target draft changed while writing translation');
  }
  return { status: 'ready', cues: draft.cues.length, linesNeedingReview: reviewCueIds.size };
}

async function clearWork(env: CaptionTranslateEnv, jobId: string): Promise<void> {
  const media = env.REVIEW_MEDIA;
  if (!media?.list || !media.delete) return;
  let cursor: string | undefined;
  do {
    const page = await media.list({ prefix: captionWorkPrefix(jobId), ...(cursor ? { cursor } : {}) });
    if (page.objects.length) await media.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function processCaptionTranslateMessages(messages: CaptionTranslateQueueMessage[], env: CaptionTranslateEnv, ctx: ExecutionContextLike | undefined, logger: Logger, deps: TranslateDeps = {}): Promise<void> {
  for (const message of messages) {
    const p = message.body?.payload;
    if (!isCaptionTranslatePayload(p)) {
      logger.warn('[Captions] Invalid caption translate message dropped', { id: message.body?.id });
      message.ack();
      continue;
    }
    const attempts = message.attempts ?? 1;
    const startedAt = Date.now();
    try {
      // A delayed message of a job that slept until the reset runs only if it is still the job's sleeper
      // (budget-resume.ts): a wake sent the job on, or it finished. Checked before any budget is reserved.
      if (p.sleep) {
        if (!env.REVIEW_MEDIA || !(await claimCaptionSleep(env.REVIEW_MEDIA, p.jobId, p.sleep))) {
          logger.info('[Captions] A woken or finished translation\'s old delayed message; nothing to do', { jobId: p.jobId });
          message.ack();
          continue;
        }
      }
      const outcome = await runTranslateStep(env, p, deps, logger, ctx);
      if (outcome.status === 'next' || outcome.status === 'waiting_budget' || outcome.status === 'paced') {
        if (!env.MESSAGE_QUEUE) throw new Retryable('MESSAGE_QUEUE binding missing');
        // A new batch starts with its own rate-limit allowance
        if (outcome.status === 'next') await env.MESSAGE_QUEUE.send(captionTranslateMessage({ ...withoutWaits(p), nextBatch: outcome.nextBatch }));
        else if (outcome.status === 'paced') await env.MESSAGE_QUEUE.send(captionTranslateMessage(p), { delaySeconds: outcome.delaySeconds });
        else if (outcome.turn) {
          const reportedAt = outcome.turn.reported ? (deps.now?.() ?? Date.now()) : p.turnReportedAt;
          await env.MESSAGE_QUEUE.send(captionTranslateMessage({ ...withoutWaits(p), budgetTurnWait: true, ...(reportedAt === undefined ? {} : { turnReportedAt: reportedAt }) }), { delaySeconds: outcome.delaySeconds });
          logger.info('[Captions] Older videos spend the caption budget first; the translation waits its turn', { jobId: p.jobId, videoId: p.videoId, delaySeconds: outcome.delaySeconds });
        } else {
          // Asleep until the reset: recorded, so an admin's larger budget can wake it sooner (budget-resume.ts)
          const delayed = env.REVIEW_MEDIA ? await recordCaptionSleep(env.REVIEW_MEDIA, MessageType.CaptionTranslate, withoutWaits(p)) : withoutWaits(p);
          await env.MESSAGE_QUEUE.send(captionTranslateMessage(delayed), { delaySeconds: outcome.delaySeconds });
          logger.info('[Captions] Caption budget spent; the translation waits for the reset', { jobId: p.jobId, videoId: p.videoId, delaySeconds: outcome.delaySeconds });
        }
      } else if (outcome.status === 'ready') {
        const { linesNeedingReview } = outcome;
        await report(env, p, 'finish', { outcome: 'ready', minutesUsed: 0, ...(linesNeedingReview ? { linesNeedingReview } : {}) });
        await clearWork(env, p.jobId).catch(() => undefined);
        logger.job({ job: 'caption-translate', outcome: 'ok', jobId: p.jobId, videoId: p.videoId, from: p.sourceLanguage, to: p.language, source: p.source ?? 'draft', cues: outcome.cues, linesNeedingReview, durationMs: Date.now() - startedAt }, CAPTION_TRANSLATE_SLOW_MS);
      } else if (outcome.status === 'failed') {
        await report(env, p, 'finish', { outcome: 'failed', error: outcome.error });
        logger.job({ job: 'caption-translate', outcome: 'refused', jobId: p.jobId, videoId: p.videoId, reason: outcome.error, durationMs: Date.now() - startedAt }, CAPTION_TRANSLATE_SLOW_MS);
      }
      message.ack();
    } catch (error) {
      if (error instanceof JobStopped) {
        logger.info('[Captions] Caption translate job stopped', { jobId: p.jobId, reason: error.message });
        if (!error.superseded) await clearWork(env, p.jobId).catch(() => undefined);
        message.ack();
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      const rateLimited = error instanceof ProviderError && error.rateLimited;
      if (rateLimited) {
        // Expected under load: wait with backoff and jitter (its own allowance, not the queue's
        // retries), and fail the job only once the waits are used up
        const waits = p.rateLimitWaits ?? 0;
        if (waits < RATE_LIMIT_MAX_WAITS && env.MESSAGE_QUEUE) {
          const delaySeconds = rateLimitBackoffSeconds(waits);
          try {
            await env.MESSAGE_QUEUE.send(captionTranslateMessage({ ...p, rateLimitWaits: waits + 1 }), { delaySeconds });
            logger.info('[Captions] Model rate limit reached; the batch waits', { jobId: p.jobId, waits: waits + 1, delaySeconds });
            message.ack();
          } catch (sendError) {
            logger.warn('[Captions] Could not re-queue a rate-limited batch; retrying', { jobId: p.jobId, error: sendError instanceof Error ? sendError.message : String(sendError) });
            message.retry({ delaySeconds });
          }
          continue;
        }
      }
      const retryable = !rateLimited && (!(error instanceof ProviderError) || error.retryable);
      const maxAttempts = error instanceof TranslationQualityError ? CAPTION_QUALITY_MAX_ATTEMPTS : CAPTION_JOB_LAST_ATTEMPT;
      if (retryable && attempts < maxAttempts) {
        logger.warn('[Captions] Caption translate step failed; retrying', { jobId: p.jobId, attempts, reason });
        message.retry({ delaySeconds: jobRetryDelaySeconds(attempts) });
        continue;
      }
      logger.error('[Captions] Caption translate job gave up', { jobId: p.jobId, videoId: p.videoId, attempts, reason });
      try {
        if ((await report(env, p, 'finish', { outcome: 'failed', error: 'translation_failed' })) === 'ready') {
          message.ack();
          continue;
        }
      } catch (finishError) {
        if (finishError instanceof JobStopped) {
          message.ack();
          continue;
        }
        logger.error('[Captions] Could not mark the translate job failed', { jobId: p.jobId, error: finishError instanceof Error ? finishError.message : String(finishError) });
      }
      reportNeedsAction('processor', env, ctx, {
        key: captionJobNeedsActionKey(p.jobId),
        source: 'queue',
        title: error instanceof TranslationQualityError ? 'Caption translation failed quality checks' : 'Caption translation failed',
        message: reason.slice(0, 500),
        itemType: 'video',
        itemId: p.videoId,
        retry: { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: p.jobId } },
        retryLabel: 'Try again',
        extra: { jobId: p.jobId, from: p.sourceLanguage, to: p.language, source: p.source ?? 'draft', attempts, ...(rateLimited ? { rateLimitWaits: p.rateLimitWaits ?? 0 } : {}) },
      });
      message.ack();
    }
  }
}
