/**
 * AI category suggestion job (MessageType.CategorySuggest).
 *
 * kill switch → read the subject (video JSON + captions from R2, or the draft's
 * text from the message) → same text already classified? reuse → budget → model
 * → record the suggestion → (videos) write it onto the video when the rules
 * allow (never over a person's choice) → update the search index.
 *
 * Idempotent: the input hash makes a repeat (queue retry, DLQ replay, backfill
 * re-run) reuse the stored answer, and the video write is a conditional write
 * that only touches `category`/`categorySource`. Fail safe: an AI failure never
 * touches the video. Errors are retried with backoff by the queue. What then still
 * fails: an outage of the provider leaves a video's row `pending`, and the hourly sweep
 * (queue.ts) asks again with growing waits until CATEGORY_MAX_ATTEMPTS; anything else, and
 * the end of that wait, marks the row `failed` (flagged in admin with Retry) and goes
 * to the DLQ (stored + alerted). Input the provider refuses fails at once.
 */
import type { Logger } from '@al-ummah/logger';
import {
  CATEGORY_DRAFT_BUDGET_SHARE,
  CATEGORY_MAX_ATTEMPTS,
  CATEGORY_MODEL,
  CATEGORY_TEST_HOOK_MODEL,
  CATEGORIZE_CONFIG_KEY,
  buildCategoryText,
  categoryInputHash,
  categorySystemPrompt,
  loadVideoCategories,
  categoryPatchForVideo,
  categoryUserMessage,
  findCategorySuggestionByHash,
  getCategorySuggestion,
  markCategorySuggestionPending,
  parseCategoryResponse,
  kidsCategoryConflict,
  parseOptions,
  recordCategorySuggestionResult,
  resolveCategorizeConfig,
  readPublishedCaptionFile,
  syncSearchDocument,
  testHookScores,
  vttToText,
  type CategoryScore,
  type ContentFlagFields,
  type CategorySuggestPayload,
  type CategorySuggestionRow,
  type D1Database,
  type SearchDb,
} from '@al-ummah/shared-types';
import { runModel, type AiBinding, type AiContext } from '../moderation/ai';
import { closeKidsCheckItem, repairOrThrow } from '../handlers/search-index';
import { isRefusedInput } from '../review/provider';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { neuronsFor } from '../moderation/pricing';
import { estimateTokens } from '../moderation/text';
import { CATEGORIZE_FEATURE } from '../moderation/usage';
import { isInternalVideoKey } from '@al-ummah/shared-types';
import { brandName, brandOfEnv } from '@al-ummah/tenancy';

/** The R2 calls the job needs (conditional put returns null when the etag moved on). */
export interface CasBucket {
  get(key: string): Promise<{ etag: string; uploaded?: Date; text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { onlyIf?: { etagMatches: string }; httpMetadata?: { contentType?: string } }): Promise<{ uploaded?: Date } | null | void>;
}

export interface CategorizeEnv {
  REPORTS_DB: D1Database;
  SEARCH_DB?: D1Database | undefined;
  videos?: CasBucket | undefined;
  subtitles?: CasBucket | undefined;
  AI?: AiBinding | undefined;
  AI_GATEWAY_ID?: string | undefined;
  AI_CATEGORIZE_ENABLED?: string | undefined;
  /** "true" on QA and stage only: `[e2e-category:<value>]` in the text answers without a model call. */
  CATEGORY_AI_TEST_HOOK?: string | undefined;
}

export type CategorizeOutcome =
  | { status: 'done'; result: string; category?: string | null; applied?: boolean }
  | { status: 'retry'; error: string }
  | { status: 'failed'; error: string };

const REASONS = new Set(['draft', 'upload', 'edit', 'backfill', 'retry']);
const MAX_OUTPUT_TOKENS = 150;
const CAS_ATTEMPTS = 5;
/** Caption bytes read per track: the excerpt sent is a few thousand characters. */
const CAPTION_READ_CHARS = 20_000;

export function isCategorizePayload(value: unknown): value is CategorySuggestPayload {
  const p = value as CategorySuggestPayload | null;
  return !!p && typeof p === 'object' && typeof p.subjectId === 'string' && p.subjectId.length > 0 && p.subjectId.length <= 200
    && (p.subjectType === 'video' || p.subjectType === 'draft') && REASONS.has(p.reason);
}

/** Worst-case neurons of one suggestion (prompt + text in, the JSON answer out), with margin. */
export function estimateCategorizeNeurons(text: string, brandName: string): number {
  return neuronsFor(CATEGORY_MODEL, estimateTokens(categorySystemPrompt(brandName)) + estimateTokens(text) + 30, MAX_OUTPUT_TOKENS) * 1.25;
}

export async function loadCategorizeConfig(env: Pick<CategorizeEnv, 'REPORTS_DB' | 'AI_CATEGORIZE_ENABLED'>) {
  const row = await env.REPORTS_DB.prepare('SELECT value FROM moderation_config WHERE key = ?').bind(CATEGORIZE_CONFIG_KEY).first<{ value: string }>();
  let stored: unknown;
  try {
    stored = row?.value ? JSON.parse(row.value) : undefined;
  } catch {
    stored = undefined;
  }
  return resolveCategorizeConfig(stored, { enabled: env.AI_CATEGORIZE_ENABLED });
}

interface StoredVideo {
  id?: string;
  title?: string;
  titleLocalized?: Record<string, string>;
  description?: string | null;
  descriptionLocalized?: Record<string, string>;
  tags?: string[];
  category?: string | null;
  categorySource?: 'uploader' | 'ai' | 'admin' | null;
  subtitleLanguages?: string[];
  subtitles?: Array<{ language?: string; isDefault?: boolean; status?: string }>;
  isDeleted?: boolean;
  [key: string]: unknown;
}

async function readVideo(bucket: CasBucket, id: string): Promise<{ video: StoredVideo; etag: string } | null> {
  if (isInternalVideoKey(id)) return null;
  const object = await bucket.get(id);
  if (!object) return null;
  return { video: JSON.parse(await object.text()) as StoredVideo, etag: object.etag };
}

/** Caption text, Arabic and English tracks first (default track before others). */
async function readCaptions(bucket: CasBucket | undefined, video: StoredVideo, logger: Logger): Promise<string> {
  if (!bucket) return '';
  const tracks = (video.subtitles ?? []).filter((t) => t?.language && t.status !== 'error');
  const languages = [...new Set([
    ...tracks.filter((t) => t.isDefault).map((t) => t.language as string),
    ...['ar', 'en'].filter((l) => tracks.some((t) => t.language === l) || video.subtitleLanguages?.includes(l)),
  ])].slice(0, 2);
  const parts: string[] = [];
  for (const language of languages) {
    try {
      const object = await readPublishedCaptionFile(bucket, video.id as string, language);
      if (object) parts.push(vttToText((await object.text()).slice(0, CAPTION_READ_CHARS)));
    } catch (error) {
      logger.warn('[Categorize] Captions unreadable; classifying without them', { videoId: video.id, language, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return parts.join(' ');
}


/** The suggestion row of a video deleted for good (it names the uploader): removed, never recorded. */
async function forgetSuggestion(db: SearchDb, subjectId: string): Promise<void> {
  await db.prepare('DELETE FROM category_suggestions WHERE subject_id = ?').bind(subjectId).run();
}

/**
 * Write the suggestion onto the video when `categoryPatchForVideo` allows it, as a
 * conditional write on the fresh object, then refresh its search row.
 */
async function applyToVideo(
  env: CategorizeEnv,
  videoId: string,
  scores: CategoryScore[],
  mode: 'upload' | 'backfill',
  threshold: number,
  logger: Logger,
): Promise<{ applied: boolean; previousCategory: string | null; previousSource: string | null; missing?: boolean; gone?: boolean }> {
  const bucket = env.videos!;
  for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt++) {
    const current = await readVideo(bucket, videoId);
    if (!current || current.video.isDeleted) return { applied: false, previousCategory: null, previousSource: null, missing: true, gone: !current };
    const { video, etag } = current;
    const previousCategory = video.category ?? null;
    const previousSource = video.categorySource ?? null;
    const patch = categoryPatchForVideo(video, scores, mode, threshold);
    if (!patch) {
      const applied = video.categorySource === 'ai' && !!video.category && video.category === scores[0]?.category;
      return { applied, previousCategory, previousSource };
    }
    if (kidsCategoryConflict(video as ContentFlagFields, patch.category)) return { applied: false, previousCategory, previousSource };
    const next: StoredVideo = { ...video };
    if (patch.category) {
      next.category = patch.category;
      next.categorySource = 'ai';
    } else {
      delete next.category;
      delete next.categorySource;
    }
    const written = await bucket.put(videoId, JSON.stringify(next), { onlyIf: { etagMatches: etag }, httpMetadata: { contentType: 'application/json' } });
    if (written === null) {
      logger.debug('[Categorize] Video changed meanwhile; re-reading', { videoId, attempt });
      continue;
    }
    const version = (written as { uploaded?: Date } | undefined)?.uploaded?.getTime() ?? Date.now();
    if (env.SEARCH_DB) {
      try {
        await syncSearchDocument(env.SEARCH_DB as unknown as SearchDb, 'video', videoId, next, { version, onFailedKidsCheckClosed: () => closeKidsCheckItem(env, videoId) });
      } catch (error) {
        // The category is already stored: the repair job rewrites this video's row (never only logged).
        // Not rethrown when D1 refuses the record too: a retry would re-run the model for nothing;
        // the weekly reconcile pass rewrites the row.
        await repairOrThrow(env.SEARCH_DB as unknown as SearchDb, { entity: 'video', id: videoId, reason: 'search-write' }, error, logger).catch((lost) =>
          logger.error('[Categorize] Search index write lost; the reconcile pass rewrites it', { alert: 'index_write_lost', videoId, error: lost instanceof Error ? lost.message : String(lost) }),
        );
      }
    }
    logger.info('[Categorize] Category written onto video', { videoId, category: patch.category, previousCategory, previousSource, mode });
    return { applied: !!patch.category, previousCategory, previousSource };
  }
  throw new Error(`Video ${videoId} kept changing; category not written after ${CAS_ATTEMPTS} attempts`);
}

export async function handleCategorySuggest(
  payload: CategorySuggestPayload,
  env: CategorizeEnv,
  logger: Logger,
  opts: { lastAttempt: boolean; now?: number } = { lastAttempt: true },
): Promise<CategorizeOutcome> {
  const now = opts.now ?? Date.now();
  if (!env.SEARCH_DB) {
    logger.error('[Categorize] SEARCH_DB not bound; suggestion dropped', { subjectId: payload.subjectId });
    return { status: 'done', result: 'unconfigured' };
  }
  const db = env.SEARCH_DB as unknown as SearchDb;
  const { subjectId, subjectType } = payload;
  // The admin-managed list: the prompt names only active categories, and answers map onto them
  await loadVideoCategories(db);

  let row: CategorySuggestionRow | null = await getCategorySuggestion(db, subjectId);
  if (!row) {
    // Sent without a row (DLQ replay after a purge, an older producer): start one
    await markCategorySuggestionPending(db, { subjectId, subjectType, reason: payload.reason === 'retry' ? 'upload' : payload.reason, userId: payload.requestedBy, now });
    row = await getCategorySuggestion(db, subjectId);
  }
  const mode: 'upload' | 'backfill' = row?.reason === 'backfill' ? 'backfill' : 'upload';

  // ---- the text ----
  let text: string;
  if (subjectType === 'draft') {
    text = buildCategoryText(payload.text ?? {});
  } else {
    if (!env.videos) {
      logger.error('[Categorize] videos bucket not bound; suggestion dropped', { subjectId });
      return { status: 'done', result: 'unconfigured' };
    }
    const current = await readVideo(env.videos, subjectId);
    if (!current) {
      // Deleted for good (purged or erased): its suggestion row would only keep the uploader's id
      await forgetSuggestion(db, subjectId);
      return { status: 'done', result: 'missing' };
    }
    if (current.video.isDeleted) {
      await recordCategorySuggestionResult(db, subjectId, { status: 'empty', error: 'video_missing', now });
      return { status: 'done', result: 'missing' };
    }
    const transcript = await readCaptions(env.subtitles, current.video, logger);
    text = buildCategoryText({ ...current.video, transcript });
  }
  if (!text) {
    await recordCategorySuggestionResult(db, subjectId, { status: 'empty', now });
    return { status: 'done', result: 'empty' };
  }
  const inputHash = await categoryInputHash(text);
  const config = await loadCategorizeConfig(env);

  // ---- the answer: stored, cached, test hook or model ----
  let scores: CategoryScore[] | null = null;
  let model: string | null = null;
  let source = 'model';
  if (row?.status === 'done' && row.input_hash === inputHash) {
    scores = parseOptions(row.options_json);
    model = row.model;
    source = 'stored';
  }
  if (!scores?.length) {
    const cached = await findCategorySuggestionByHash(db, inputHash);
    if (cached) {
      scores = parseOptions(cached.options_json);
      model = cached.model;
      source = 'cached';
    }
  }
  if (!scores?.length && env.CATEGORY_AI_TEST_HOOK === 'true') {
    const hooked = testHookScores(text);
    if (hooked) {
      scores = hooked;
      model = CATEGORY_TEST_HOOK_MODEL;
      source = 'test-hook';
    }
  }
  if (!scores?.length) {
    if (!config.enabled || !config.envEnabled || !env.AI) {
      await recordCategorySuggestionResult(db, subjectId, { status: 'disabled', inputHash, now });
      logger.info('[Categorize] AI suggestions are switched off; flagged for admin', { subjectId, enabled: config.enabled, envEnabled: config.envEnabled, hasAi: !!env.AI });
      return { status: 'done', result: 'disabled' };
    }
    const estimate = estimateCategorizeNeurons(text, brandName(brandOfEnv(env), 'en'));
    // Form suggestions stop at their share of the cap, so typing in forms can never use up the budget uploads and the backfill need
    const cap = subjectType === 'draft' ? Math.floor(config.dailyNeuronCap * CATEGORY_DRAFT_BUDGET_SHARE) : config.dailyNeuronCap;
    if (!(await reserveBudget(env.REPORTS_DB, cap, estimate, now, CATEGORIZE_FEATURE))) {
      if (subjectType === 'draft') {
        await recordCategorySuggestionResult(db, subjectId, { status: 'budget', inputHash, error: 'draft_budget_share_reached', now });
        logger.warn('[Categorize] Form suggestions reached their share of the daily cap', { subjectId, cap });
        return { status: 'done', result: 'budget' };
      }
      await recordCategorySuggestionResult(db, subjectId, { status: 'budget', inputHash, error: 'daily_budget_reached', now });
      logger.warn('[Categorize] Daily neuron cap reached; flagged for admin, retried by the daily sweep', { alert: 'category_suggest_budget', subjectId, cap: config.dailyNeuronCap });
      return { status: 'done', result: 'budget' };
    }
    const systemPrompt = categorySystemPrompt(brandName(brandOfEnv(env), 'en'));
    let answered = false;
    const ctx: AiContext = { ai: env.AI, db: env.REPORTS_DB, logger, gatewayId: env.AI_GATEWAY_ID || undefined, surface: `category_${subjectType}`, spent: 0, now, feature: CATEGORIZE_FEATURE };
    try {
      const result = await runModel(
        ctx,
        CATEGORY_MODEL,
        {
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: categoryUserMessage(text) },
          ],
          max_tokens: MAX_OUTPUT_TOKENS,
          temperature: 0,
        },
        estimateTokens(systemPrompt) + estimateTokens(text),
        (r) => estimateTokens(typeof (r as { response?: unknown })?.response === 'string' ? (r as { response: string }).response : JSON.stringify((r as { response?: unknown })?.response ?? '')),
      );
      answered = true;
      scores = parseCategoryResponse(result);
      model = CATEGORY_MODEL;
    } catch (error) {
      await settleBudget(env.REPORTS_DB, estimate, ctx.spent, now, CATEGORIZE_FEATURE);
      const message = error instanceof Error ? error.message : String(error);
      const refused = !answered && isRefusedInput(message);
      if (!refused && !opts.lastAttempt) {
        await recordCategorySuggestionResult(db, subjectId, { status: 'pending', inputHash, error: message, attempt: true, now });
        logger.warn('[Categorize] Model call failed; will retry', { subjectId, error: message });
        return { status: 'retry', error: message };
      }
      if (!refused && !answered) {
        if (subjectType === 'draft') {
          // A form nobody waits at any more: the video made from it asks for its own suggestion
          await recordCategorySuggestionResult(db, subjectId, { status: 'failed', inputHash, error: message, attempt: true, now });
          logger.warn('[Categorize] The AI service is down; the form gets no suggestion', { subjectId, error: message });
          return { status: 'done', result: 'outage' };
        }
        const attempts = (row?.attempts ?? 0) + 1;
        if (attempts < CATEGORY_MAX_ATTEMPTS) {
          await recordCategorySuggestionResult(db, subjectId, { status: 'pending', inputHash, error: message, attempt: true, now });
          logger.warn('[Categorize] The AI service is down; the hourly sweep asks again', { subjectId, attempts, error: message });
          return { status: 'done', result: 'outage' };
        }
      }
      await recordCategorySuggestionResult(db, subjectId, { status: 'failed', inputHash, error: message, attempt: true, now });
      logger.error('[Categorize] Suggestion failed for good; flagged for admin', { alert: 'category_suggest_failed', subjectId, subjectType, error: message });
      return { status: 'failed', error: message };
    }
    await settleBudget(env.REPORTS_DB, estimate, ctx.spent, now, CATEGORIZE_FEATURE);
  }

  // ---- apply (videos) and record ----
  let applied = false;
  let previousCategory: string | null = null;
  let previousSource: string | null = null;
  if (subjectType === 'video') {
    try {
      const outcome = await applyToVideo(env, subjectId, scores, mode, config.threshold, logger);
      if (outcome.missing) {
        if (outcome.gone) await forgetSuggestion(db, subjectId);
        else await recordCategorySuggestionResult(db, subjectId, { status: 'empty', error: 'video_missing', now });
        return { status: 'done', result: 'missing' };
      }
      ({ applied, previousCategory, previousSource } = outcome);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!opts.lastAttempt) {
        await recordCategorySuggestionResult(db, subjectId, { status: 'pending', inputHash, scores, model, threshold: config.threshold, error: message, attempt: true, now });
        return { status: 'retry', error: message };
      }
      await recordCategorySuggestionResult(db, subjectId, { status: 'failed', inputHash, scores, model, threshold: config.threshold, error: message, attempt: true, now });
      logger.error('[Categorize] Writing the category failed on the last attempt; flagged for admin', { alert: 'category_suggest_failed', subjectId, error: message });
      return { status: 'failed', error: message };
    }
  }
  await recordCategorySuggestionResult(db, subjectId, {
    status: 'done',
    inputHash,
    scores,
    model,
    threshold: config.threshold,
    ...(subjectType === 'video' ? { applied, previousCategory, previousSource } : {}),
    now,
  });
  logger.info('[Categorize] Suggestion ready', { subjectId, subjectType, mode, source, model, category: scores[0]?.category, confidence: scores[0]?.confidence, applied });
  return { status: 'done', result: source, category: scores[0]?.category ?? null, applied };
}
