/**
 * `video.suggest` (MessageType.VideoSuggest): tags suggested by Workers AI from a video's own text
 * (docs/features/25-tag-suggestions.md; wiki TOOLS-ADMIN TA-18, TA-21).
 *
 * api-videos sends the text once for each different text (its hash is the job's id) with the Quran
 * already taken out; answers wait in SEARCH_DB `video_suggestion_jobs`. The switch, the daily cap and
 * the test hook are the category suggestions'; tag suggestions stop at the same share of the cap, so
 * they never use up what uploads need. The queue retries with backoff; the last failure goes to the
 * DLQ and the admin Errors page. Nobody waits: the tag field shows what word matching found.
 */
import type { Logger } from '@al-ummah/logger';
import {
  CATEGORY_DRAFT_BUDGET_SHARE,
  getVideoSuggestJob,
  INLINE_TRANSLATE_MODELS,
  isQuranText,
  isVideoSuggestPayload,
  MessageType,
  readVideoTags,
  recordVideoSuggestJob,
  storeVideoSuggestions,
  VIDEO_SUGGEST_KEEP_MS,
  VIDEO_TAGS_PROMPT,
  videoTagsMessage,
  type QuranIndex,
  type SearchDb,
  type VideoSuggestPayload,
  type VideoTagSuggestion,
} from '@al-ummah/shared-types';
import { loadCategorizeConfig, type CategorizeEnv } from '../categorize/job';
import { CATEGORIZE_MAX_RETRIES, retryDelaySeconds, type CategorizeQueueMessage } from '../categorize/queue';
import { chatContent, runModel, type AiContext } from '../moderation/ai';
import { reserveBudget, settleBudget } from '../moderation/budget';
import { neuronsFor } from '../moderation/pricing';
import { estimateTokens } from '../moderation/text';
import { CATEGORIZE_FEATURE } from '../moderation/usage';
import { loadQuranIndex } from '../quran/review-matcher';

export type SuggestTagsEnv = CategorizeEnv & { REVIEW_MEDIA?: Parameters<typeof loadQuranIndex>[0] };
export type SuggestTagsOutcome = { status: 'done'; result: 'done' | 'stored' | 'off' | 'budget' | 'unconfigured' } | { status: 'retry' | 'failed'; error: string };

const MAX_OUTPUT_TOKENS = 400;
const MODELS = [INLINE_TRANSLATE_MODELS.primary, INLINE_TRANSLATE_MODELS.fallback];
const TEST_HOOK_MODEL = 'test-hook';
const ARABIC = /\p{Script=Arabic}/u;

/** QA and the local stack: `[e2e-tags:one|two]` in the text is the model's answer. */
function testHookAnswer(text: string): { tags: string[] } | null {
  const marker = /\[e2e-tags:([^\]]+)\]/.exec(text);
  return marker ? { tags: marker[1]!.split('|') } : null;
}

/** Asks one model after the other until one answers with tags. */
async function ask(ctx: AiContext, message: string, read: (answer: unknown) => VideoTagSuggestion[]): Promise<{ tags: VideoTagSuggestion[]; model: string }> {
  let last: unknown;
  for (const model of MODELS) {
    try {
      const answer = await runModel(
        ctx,
        model,
        {
          messages: [{ role: 'system', content: VIDEO_TAGS_PROMPT }, { role: 'user', content: message }],
          max_tokens: MAX_OUTPUT_TOKENS,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
        },
        estimateTokens(VIDEO_TAGS_PROMPT) + estimateTokens(message),
        (result) => estimateTokens(String(chatContent(result) ?? '')),
      );
      return { tags: read(chatContent(answer)), model };
    } catch (error) {
      last = error;
      ctx.logger.warn('[SuggestTags] Model gave no usable answer', { model, error: error instanceof Error ? error.message : String(error) });
    }
  }
  throw last;
}

export async function handleVideoSuggest(payload: VideoSuggestPayload, env: SuggestTagsEnv, logger: Logger, opts: { lastAttempt: boolean; now?: number }): Promise<SuggestTagsOutcome> {
  const now = opts.now ?? Date.now();
  const { id, sections, videoId } = payload;
  if (!env.SEARCH_DB) {
    logger.error('[SuggestTags] SEARCH_DB not bound; suggestion dropped', { id });
    return { status: 'done', result: 'unconfigured' };
  }
  const db = env.SEARCH_DB as unknown as SearchDb;
  const job = await getVideoSuggestJob(db, id);
  // Answered already (a repeated message), or deleted since (its account or video was)
  if (!job || job.status === 'done') return { status: 'done', result: 'stored' };

  const settle = (status: 'off' | 'budget') => recordVideoSuggestJob(db, id, { status }, now).then(() => ({ status: 'done' as const, result: status }));
  const text = sections.map((section) => section.text).join('\n');
  try {
    const index: QuranIndex | null = await loadQuranIndex(env.REVIEW_MEDIA, now);
    const read = (answer: unknown) => readVideoTags(answer, sections, (phrase) => isQuranText(index, phrase))
      // Without a fresh copy to check against, an Arabic phrase could be a verse
      .filter(({ tag }) => index || !ARABIC.test(tag) || tag.split(' ').length < 3);
    const hooked = env.CATEGORY_AI_TEST_HOOK === 'true' ? testHookAnswer(text) : null;
    let answer: { tags: VideoTagSuggestion[]; model: string };
    if (hooked) answer = { tags: read(hooked), model: TEST_HOOK_MODEL };
    else {
      const config = await loadCategorizeConfig(env);
      if (!config.enabled || !config.envEnabled || !env.AI) return await settle('off');
      const message = videoTagsMessage(sections);
      const input = estimateTokens(VIDEO_TAGS_PROMPT) + estimateTokens(message) + 30;
      const estimate = MODELS.reduce((sum, model) => sum + neuronsFor(model, input, MAX_OUTPUT_TOKENS), 0) * 1.25;
      if (!(await reserveBudget(env.REPORTS_DB, Math.floor(config.dailyNeuronCap * CATEGORY_DRAFT_BUDGET_SHARE), estimate, now, CATEGORIZE_FEATURE))) {
        logger.warn('[SuggestTags] The day\'s share for form suggestions is used up', { id });
        return await settle('budget');
      }
      const ctx: AiContext = { ai: env.AI, db: env.REPORTS_DB, logger, gatewayId: env.AI_GATEWAY_ID || undefined, surface: 'video_tags', spent: 0, now, feature: CATEGORIZE_FEATURE };
      try {
        answer = await ask(ctx, message, read);
      } finally {
        await settleBudget(env.REPORTS_DB, estimate, ctx.spent, now, CATEGORIZE_FEATURE);
      }
    }
    if (videoId) await storeVideoSuggestions(db, { videoId, source: 'ai', tags: answer.tags }, now);
    await recordVideoSuggestJob(db, id, { status: 'done', result: answer.tags, model: answer.model, attempt: true }, now);
    logger.info('[SuggestTags] Tags suggested', { id, videoId, model: answer.model, tags: answer.tags.length });
    return { status: 'done', result: 'done' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await recordVideoSuggestJob(db, id, { status: opts.lastAttempt ? 'failed' : 'pending', error: message, attempt: true }, now);
    if (!opts.lastAttempt) return { status: 'retry', error: message };
    logger.error('[SuggestTags] Tag suggestions failed on the last attempt', { alert: 'video_suggest_failed', id, videoId, error: message });
    return { status: 'failed', error: message };
  }
}

export function isVideoSuggestMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.VideoSuggest;
}

export async function processVideoSuggestMessages(messages: CategorizeQueueMessage[], env: SuggestTagsEnv, logger: Logger): Promise<void> {
  for (const message of messages) {
    const payload = message.body?.payload;
    if (!isVideoSuggestPayload(payload)) {
      logger.warn('[SuggestTags] Invalid message dropped', { id: message.body?.id });
      message.ack();
      continue;
    }
    const attempts = message.attempts ?? 1;
    try {
      const outcome = await handleVideoSuggest(payload, env, logger, { lastAttempt: attempts > CATEGORIZE_MAX_RETRIES });
      if (outcome.status === 'done') message.ack();
      // After the last attempt one more retry hands the message to the DLQ (stored, alerted, Retry in admin)
      else message.retry(outcome.status === 'retry' ? { delaySeconds: retryDelaySeconds(attempts) } : undefined);
    } catch (error) {
      logger.error('[SuggestTags] Job failed', { id: payload.id, attempts, error: error instanceof Error ? error.message : String(error) });
      message.retry({ delaySeconds: retryDelaySeconds(attempts) });
    }
  }
}

/** Daily: answers past their time go; the text is asked about again when somebody opens the form. */
export async function purgeVideoSuggestJobs(db: SearchDb | undefined, now = Date.now()): Promise<number> {
  if (!db) return 0;
  const { results } = await db.prepare('DELETE FROM video_suggestion_jobs WHERE updated_at < ? RETURNING id').bind(now - VIDEO_SUGGEST_KEEP_MS).all();
  return results?.length ?? 0;
}
