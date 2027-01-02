import { AlUmmahMessage, MessageType, QueueEnvironment } from './types';
import { erasureRetryDelaySeconds } from './contact/erase';

/** Account erasure steps: retried with backoff, then dead-lettered (shown on the admin Errors page). */
const ERASURE_TYPES: readonly number[] = [MessageType.UserDataErased, MessageType.ContactDataErase, MessageType.ArchiveTitlesErase];
import { MessageProcessor } from './messageProcessor';
import type { createLogger } from '@al-ummah/logger';
import { savedSettingsFromSearchDb, withTenancy } from '@al-ummah/tenancy/worker';
import { loggerFor } from './lib/logger';
import { purgeExpiredNotifications, trimNotificationInboxes } from './lib/notifications-store';
import { whileInTime } from './model-time';
import { handleImageReviewScan, handleVideoReviewAppeal, handleVideoReviewScan, holdDeadReview, isImageReviewPayload, isReviewAppealPayload, isReviewScanPayload, type ReviewConsumerEnv } from './review/consumer';
import { handleImageResend, IMAGE_RESEND_PATH, resendImageResults, type ResendEnv } from './review/resend';
import { handleModerationScan, isScanPayload } from './moderation/consumer';
import { purgeExpiredModerationData } from './moderation/store';
import { purgeExpiredAdminHistory } from './erasure/admin-history';
import { purgeExpiredTitleRefs } from './erasure/archive-titles';
import { purgeExpiredTombstones } from './erasure/tombstones';
import { isDeadLetterQueue, processDeadLetterBatch } from './dlq/consumer';
import { deadLetterJob } from './dlq/jobs';
import { describeDeadLetters, listDeadLetters, purgeExpiredDeadLetters, replayDeadLetter, type DeadLetterRecord } from './dlq/store';
import { getApiKey } from './lib/websocket-notify';
import { emitJob, MESSAGE_PIPELINES, withIndexedVideos, withJobPokes, type JobSourceDb } from '@al-ummah/shared-types';
import { batchJob, constantTimeEqual, scrubOrigin, reportNeedsAction, reportServerError, resolveNeedsAction, withErrorReporting, type ExecutionContextLike } from '@al-ummah/shared-types';
// Request/job trail for error context (ids, failed upstream calls, breadcrumbs); registers itself with the reporter
import { runWithErrorTrail } from '@al-ummah/shared-types/error-trail';
import { importLegacyRollups } from './lib/analytics-rollup';
import { ingestBatchToLake } from './lake/ingest';
import { purgeViewerKeys } from './lake/viewer-keys';
import { purgeExpiredAnalyticsDedupe } from './lib/analytics-counters';
import { resumeStalledImports } from './lib/post-counters';
import { isCategorizeMessage, processCategorizeMessages, sweepCategorySuggestions, type CategorizeQueueMessage } from './categorize/queue';
import type { CategorizeEnv } from './categorize/job';
import { isVideoSuggestMessage, processVideoSuggestMessages, purgeVideoSuggestJobs, type SuggestTagsEnv } from './suggest-tags/job';
import { KIDS_CHECK_RETRY_PATH, handleKidsCheckRetry, isKidsCheckMessage, processKidsCheckMessages, type KidsCheckQueueMessage } from './kids-check/queue';
import type { KidsCheckEnv } from './kids-check/job';
import { isShortsSuggestMessage, processShortsSuggestMessages, type ShortsSuggestQueueMessage } from './shorts/queue';
import type { ShortsSuggestEnv } from './shorts/suggest';
import { isQuranSyncMessage, processQuranSyncMessages, quranSyncMessage, runQuranDaily, type QuranQueueMessage, type QuranSyncEnv } from './quran/sync';
import { isCaptionJobMessage, processCaptionJobMessages, type CaptionJobEnv, type CaptionJobQueueMessage } from './captions/job';
import { isSocialMessage, processSocialMessages, runXCapWake, type SocialQueueEnv, type SocialQueueMessage } from './social/consumer';
import { handleInternalTranslate, isMetadataTranslateMessage, processMetadataTranslateMessages, type InlineTranslateEnv, type MetadataTranslateQueueMessage } from './captions/inline';
import { isCaptionTranslateMessage, processCaptionTranslateMessages, type CaptionTranslateEnv, type CaptionTranslateQueueMessage } from './captions/translate';
import { captionClaimMessage, claimFromRetryBody, isCaptionClaimMessage, processCaptionClaimMessages, type CaptionClaimEnv, type CaptionClaimQueueMessage } from './captions/claim';
import { isTranscriptIndexMessage, processTranscriptIndexMessages, transcriptIndexFromRetryBody, transcriptIndexMessage, type TranscriptIndexEnv, type TranscriptIndexQueueMessage } from './search/transcripts';
import { captionClaimStateKey, type CaptionClaimState } from '@al-ummah/shared-types';
import type { SearchDb } from '@al-ummah/shared-types';
import { processReviewAlertBatch } from './review-alerts/consumer';
import { handleReviewAlertsInternal } from './review-alerts/internal';
import { handleStaffAlert } from './staff-alerts';
import { purgeExpiredReviewAlerts } from './review-alerts/store';
import { resolvePushProviders } from './push/provider';
import { CAPTION_BUDGET_CHECK_PATH, checkCaptionBudget, runCaptionBudgetNotice, type CaptionBudgetNoticeEnv } from './captions/budget-notice';
import { CAPTION_BUDGET_RESUME_PATH, isCaptionBudgetResumeMessage, processCaptionBudgetResumeMessages, requestCaptionBudgetResume, type CaptionResumeEnv, type CaptionResumeQueueMessage } from './captions/budget-resume';
import { purgeModelSlots } from './captions/model-pace';
import { purgeCaptionJobSpendRows } from './captions/budget-order';
import { ownHostsOfEnv } from '@al-ummah/tenancy';

interface QueueMessage<T> {
  /** Queue message id (Cloudflare Queues). */
  id?: string;
  body: T;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
  /** Delivery attempt, starting at 1 (Cloudflare Queues). */
  attempts?: number;
}

interface MessageBatch<T> {
  /** Name of the queue the batch came from. */
  queue?: string;
  messages: QueueMessage<T>[];
}

/** Matches max_retries of the moderation consumer in the wrangler configs. */
export const MODERATION_MAX_RETRIES = 3;
/** Matches max_retries of the videos consumer in the wrangler configs (then routes to al-ummah-now-dlq). */
export const VIDEOS_MAX_RETRIES = 3;
/** Backoff delays (seconds) when retrying a failed analytics counter flush before Cloudflare moves the message to the DLQ. */
export const ANALYTICS_FLUSH_RETRY_DELAYS_SECONDS = [10, 30, 60] as const;

export function analyticsFlushRetryDelaySeconds(attempts: number): number | undefined {
  if (attempts > VIDEOS_MAX_RETRIES) return undefined;
  return ANALYTICS_FLUSH_RETRY_DELAYS_SECONDS[Math.max(0, Math.min(attempts - 1, ANALYTICS_FLUSH_RETRY_DELAYS_SECONDS.length - 1))];
}

/** Moderation queue (Epic 28): one AI scan per message; see src/moderation/consumer.ts. */
export async function processModerationBatch(
  batch: MessageBatch<AlUmmahMessage>,
  env: QueueEnvironment,
  logger: ReturnType<typeof createLogger>
): Promise<void> {
  const runStartedAt = Date.now();
  for (const message of batch.messages) {
    const payload = message.body?.payload;
    // Pre-publication review (docs/specs/VIDEO-REVIEW.md §4) shares the moderation queue
    if (message.body?.type === MessageType.VideoReviewScan || message.body?.type === MessageType.VideoReviewAppeal || message.body?.type === MessageType.ImageReviewScan) {
      await processReviewMessage(message, env as unknown as ReviewConsumerEnv, logger, runStartedAt);
      continue;
    }
    if (!isScanPayload(payload)) {
      logger.warn('[Moderation] Invalid scan message dropped', { id: message.body?.id });
      message.ack();
      continue;
    }
    try {
      const lastAttempt = (message.attempts ?? 1) > MODERATION_MAX_RETRIES;
      const outcome = await handleModerationScan(payload, env, logger, { lastAttempt });
      if (outcome.status === 'retry') message.retry();
      else message.ack();
    } catch (error) {
      // D1 or config failure: let the queue retry (then DLQ). Content is never touched.
      logger.error('[Moderation] Scan failed', { id: message.body?.id, error: error instanceof Error ? error.message : String(error) });
      message.retry();
    }
  }
}

/** One review message: a scan (models) or an appeal (a D1 row). Retries like a moderation scan. */
async function processReviewMessage(message: QueueMessage<AlUmmahMessage>, env: ReviewConsumerEnv, logger: ReturnType<typeof createLogger>, runStartedAt: number): Promise<void> {
  const payload = message.body?.payload;
  try {
    if (message.body?.type === MessageType.VideoReviewAppeal) {
      if (!isReviewAppealPayload(payload)) {
        logger.warn('[Review] Invalid appeal message dropped', { id: message.body?.id });
        message.ack();
        return;
      }
      await handleVideoReviewAppeal(payload, env, logger);
      message.ack();
      return;
    }
    if (message.body?.type === MessageType.ImageReviewScan) {
      if (!isImageReviewPayload(payload)) {
        logger.warn('[Review] Invalid image scan dropped', { id: message.body?.id });
        message.ack();
        return;
      }
      const lastAttempt = (message.attempts ?? 1) > MODERATION_MAX_RETRIES;
      const outcome = await handleImageReviewScan(payload, env, logger, { lastAttempt });
      if (outcome.status === 'retry') message.retry();
      else message.ack();
      return;
    }
    if (!isReviewScanPayload(payload)) {
      logger.warn('[Review] Invalid scan message dropped', { id: message.body?.id });
      message.ack();
      return;
    }
    const lastAttempt = (message.attempts ?? 1) > MODERATION_MAX_RETRIES;
    const outcome = await handleVideoReviewScan(payload, env, logger, { lastAttempt, runStartedAt });
    if (outcome.status === 'retry') message.retry(outcome.delaySeconds ? { delaySeconds: outcome.delaySeconds } : undefined);
    else message.ack();
  } catch (error) {
    // D1 failure: the queue retries, then the DLQ alerts. The video stays held (fail safe).
    logger.error('[Review] Message failed', { id: message.body?.id, error: error instanceof Error ? error.message : String(error) });
    message.retry();
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Constant-time comparison of the X-API-Key header with INTERNAL_API_KEY. */
async function isInternalCaller(request: Request, env: QueueEnvironment): Promise<boolean> {
  const expected = await getApiKey(env.INTERNAL_API_KEY);
  return constantTimeEqual(request.headers.get('X-API-Key'), expected);
}

/**
 * Internal dead-letter API (X-API-Key = INTERNAL_API_KEY):
 *   GET  /dlq?limit=50&all=1   newest dead letters (all=1 includes replayed ones)
 *   POST /dlq/replay {"id"}    re-send one stored message to the videos queue
 *   POST /dlq/describe {"ids"} admin job and replay state of stored dead letters (admin-api needs-action sweep)
 */
export async function handleDeadLetterRequest(
  request: Request,
  url: URL,
  env: QueueEnvironment,
  logger: ReturnType<typeof createLogger>,
  ctx?: ExecutionContextLike
): Promise<Response> {
  if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
  if (!env.NOTIFICATIONS_DB) return json({ error: 'NOTIFICATIONS_DB not bound' }, 503);

  if (url.pathname === '/dlq' && request.method === 'GET') {
    const limit = Number(url.searchParams.get('limit') ?? 50) || 50;
    const deadLetters = await listDeadLetters(env.NOTIFICATIONS_DB, { limit, includeReplayed: url.searchParams.get('all') === '1' });
    return json({ deadLetters });
  }
  if (url.pathname === '/dlq/replay' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
    if (!body || typeof body.id !== 'string' || !body.id) return json({ error: 'id is required' }, 400);
    const outcome = await replayDeadLetter(env.NOTIFICATIONS_DB, env.MESSAGE_QUEUE, body.id, Date.now(), env.SEARCH_DB);
    logger.info('[DLQ] Replay requested', { id: body.id, status: outcome.status });
    // Replayed by any caller: the item on the Errors page is done
    if (outcome.status === 'replayed') {
      resolveNeedsAction(env, ctx, `dlq:${body.id}`.slice(0, 160));
      const row = await env.NOTIFICATIONS_DB.prepare('SELECT * FROM dead_letters WHERE id = ?').bind(body.id).first<DeadLetterRecord>();
      const job = row ? deadLetterJob(row, Date.now(), true) : null;
      if (job) await emitJob(env, ctx, job);
    }
    const status = outcome.status === 'replayed' ? 200 : outcome.status === 'not_found' ? 404 : 409;
    return json(outcome, status);
  }
  // The admin-api needs-action sweep (#2198): which admin job a dead letter was, and whether it was replayed
  if (url.pathname === '/dlq/describe' && request.method === 'POST') {
    const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200) : null;
    if (!ids || ids.length > 100) return json({ error: 'ids: 1-100 dead letter ids' }, 400);
    return json({ deadLetters: await describeDeadLetters(env.NOTIFICATIONS_DB, ids) });
  }
  return json({ error: 'Method not allowed' }, 405);
}

/** POST /internal/quran/sync {"rebuild"?: boolean} (X-API-Key): queue a Content Sync run. */
export async function handleQuranSyncRequest(request: Request, env: QueueEnvironment, logger: ReturnType<typeof createLogger>): Promise<Response> {
  if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!env.MESSAGE_QUEUE) return json({ error: 'MESSAGE_QUEUE not bound' }, 503);
  const body = (await request.json().catch(() => ({}))) as { rebuild?: unknown } | null;
  await env.MESSAGE_QUEUE.send(quranSyncMessage({ reason: 'admin', rebuild: body?.rebuild !== false }) as unknown as AlUmmahMessage);
  logger.info('[Quran] Sync queued by an admin');
  return json({ queued: true }, 202);
}

/** POST /internal/captions/claim (X-API-Key): the Errors page's Retry of a claim that gave up. Queued again. */
export async function handleCaptionClaimRequest(request: Request, env: QueueEnvironment, logger: ReturnType<typeof createLogger>): Promise<Response> {
  if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!env.MESSAGE_QUEUE) return json({ error: 'MESSAGE_QUEUE not bound' }, 503);
  const payload = claimFromRetryBody(await request.json().catch(() => null));
  if (!payload) return json({ error: 'Invalid claim' }, 400);
  const subtitles = env.subtitles as { put(key: string, value: string, o?: unknown): Promise<unknown> } | undefined;
  const state: CaptionClaimState = { language: payload.language, status: 'queued', requestedAt: payload.requestedAt, requestedBy: payload.requestedBy, ...(payload.versionId ? { versionId: payload.versionId } : {}) };
  await subtitles?.put(captionClaimStateKey(payload), JSON.stringify(state), { httpMetadata: { contentType: 'application/json' } });
  await env.MESSAGE_QUEUE.send(captionClaimMessage(payload) as unknown as AlUmmahMessage);
  logger.info('[Captions] Claim queued again by an admin', { videoId: payload.videoId, language: payload.language });
  return json({ queued: true }, 202);
}

/** POST /internal/search/transcript (X-API-Key): the Errors page's Retry of a transcript index update that gave up. */
export async function handleTranscriptIndexRequest(request: Request, env: QueueEnvironment, logger: ReturnType<typeof createLogger>): Promise<Response> {
  if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!env.MESSAGE_QUEUE) return json({ error: 'MESSAGE_QUEUE not bound' }, 503);
  const payload = transcriptIndexFromRetryBody(await request.json().catch(() => null));
  if (!payload) return json({ error: 'Invalid track' }, 400);
  await env.MESSAGE_QUEUE.send(transcriptIndexMessage(payload) as unknown as AlUmmahMessage);
  logger.info('[TranscriptIndex] Queued again by an admin', { videoId: payload.videoId, language: payload.language });
  return json({ queued: true }, 202);
}

// Health check helper functions
async function checkR2Health(env: QueueEnvironment): Promise<{ status: string; message?: string }> {
  try {
    // Check if MESSAGES_BUCKET is accessible (without creating test objects)
    if (env.MESSAGES_BUCKET && typeof env.MESSAGES_BUCKET.put === 'function') {
      return { status: 'healthy' };
    } else {
      return { status: 'unhealthy', message: 'R2 bucket not properly configured' };
    }
  } catch (error) {
    return { 
      status: 'unhealthy', 
      message: error instanceof Error ? error.message : 'R2 access failed' 
    };
  }
}

async function checkQueueHealth(): Promise<{ status: string; message?: string }> {
  try {
    // Queue health is harder to check directly, but we can assume it's healthy
    // if the worker is running and processing messages
    return { status: 'healthy' };
  } catch (error) {
    return { 
      status: 'unhealthy', 
      message: error instanceof Error ? error.message : 'Queue access failed' 
    };
  }
}

async function checkDLQHealth(): Promise<{ status: string; message?: string }> {
  try {
    // Similar to queue health check
    return { status: 'healthy' };
  } catch (error) {
    return { 
      status: 'unhealthy', 
      message: error instanceof Error ? error.message : 'DLQ access failed' 
    };
  }
}

/**
 * Daily cron (wrangler `triggers.crons`): 90-day notification retention (Story 29.10).
 */
/** Hourly: move legacy R2 rollup documents into the D1 counters (see lib/analytics-rollup.ts). */
export const ROLLUP_IMPORT_CRON = '17 * * * *';

export async function runRollupImport(env: QueueEnvironment, now = Date.now()) {
  const logger = loggerFor(env);
  if (!env.NOTIFICATIONS_DB) {
    logger.warn('[Rollups] NOTIFICATIONS_DB not bound; legacy rollup import skipped');
    return null;
  }
  try {
    const result = await importLegacyRollups(env.MESSAGES_BUCKET, env.NOTIFICATIONS_DB, { now });
    if (result.imported || result.alreadyImported || result.failed || result.more) {
      logger.info('[Rollups] Legacy rollup documents imported', result);
    }
    // Community post likes / votes whose legacy import stalled (lib/post-counters.ts)
    try {
      const posts = await resumeStalledImports(env.NOTIFICATIONS_DB, env.community_posts, now);
      if (posts.resumed) logger.info('[Posts] Stalled legacy post counter imports resumed', posts);
    } catch (error) {
      logger.error('[Posts] Resuming legacy post counter imports failed', error);
    }
    return result;
  } catch (error) {
    logger.error('[Rollups] Legacy rollup import failed', error);
    return null;
  }
}

/** Hourly: delete the lake's daily viewer keys once their day is final (lake/viewer-keys.ts, design T10). */
export async function runLakeKeyPurge(env: QueueEnvironment, ctx?: ExecutionContextLike, now = Date.now()): Promise<string[]> {
  if (!env.ANALYTICS_LAKE) return [];
  try {
    const purged = await purgeViewerKeys(env.ANALYTICS_LAKE, now);
    if (purged.length) loggerFor(env).info('[Lake] Expired viewer keys deleted', { days: purged });
    if (ctx) resolveNeedsAction(env, ctx, 'analytics-lake-key-purge');
    return purged;
  } catch (error) {
    loggerFor(env).error('[Lake] Viewer key purge failed', error);
    // Privacy: a viewer key must not outlive its window (wiki AUN-ANALYTICS-LAKE §3); the bucket's
    // 3-day lifecycle rule on keys/viewer/ is the backstop, this makes the failure visible
    if (ctx) {
      reportNeedsAction('processor', env, ctx, {
        key: 'analytics-lake-key-purge',
        source: 'ops',
        title: 'Analytics lake viewer keys not purged',
        message: `The hourly purge of expired daily viewer keys failed (${error instanceof Error ? error.message : String(error)}). It retries every hour; the bucket lifecycle rule deletes keys older than 3 days.`,
      });
    }
    return [];
  }
}

/** Hourly: purge expired analytics_dedupe markers on the PK prefix (bounded per run). */
export async function runAnalyticsDedupePurge(env: QueueEnvironment, now = Date.now()) {
  const logger = loggerFor(env);
  if (!env.NOTIFICATIONS_DB) return null;
  try {
    const result = await purgeExpiredAnalyticsDedupe(env.NOTIFICATIONS_DB, now);
    if (!result.caughtUp) {
      logger.warn('[Retention] Analytics dedupe purge hit run cap; backlog remains', { ...result });
    } else if (result.deleted > 0) {
      logger.info('[Retention] Expired analytics dedupe markers deleted', { ...result });
    }
    return result;
  } catch (error) {
    logger.error('[Retention] Analytics dedupe retention failed', error);
    return null;
  }
}

/** Hourly: one notice a day while caption jobs wait for the budget, and old model-pacing slots deleted. */
export async function runCaptionHourly(env: QueueEnvironment, ctx: ExecutionContextLike | undefined, now = Date.now()) {
  const logger = loggerFor(env);
  try {
    await purgeModelSlots(env.REPORTS_DB, now);
  } catch (error) {
    logger.warn('[Captions] Model pacing purge failed', { error: error instanceof Error ? error.message : String(error) });
  }
  return runCaptionBudgetNotice(env as unknown as CaptionBudgetNoticeEnv, ctx, logger, now);
}

/**
 * Daily: the caption budget's per-job fair-share rows (captions/budget-order.ts) older than 35 days
 * are deleted, a bounded number a run. A failure goes to the admin Errors page; the next day's run
 * tries again (the purge is idempotent).
 */
export async function runCaptionSpendRetention(env: QueueEnvironment, ctx: ExecutionContextLike | undefined, now = Date.now()) {
  const logger = loggerFor(env);
  try {
    const result = await purgeCaptionJobSpendRows(env.REPORTS_DB, now);
    if (!result.caughtUp) logger.warn('[Retention] Caption job spend purge hit its run cap; the rest goes tomorrow', { ...result });
    else if (result.deleted > 0) logger.info('[Retention] Old caption job spend rows deleted', { ...result });
    return result;
  } catch (error) {
    logger.error('[Retention] Caption job spend retention failed', error);
    reportServerError('processor', env, ctx, error, { route: 'cron:caption-spend-retention', extra: { retriesAt: 'next daily run (03:41 UTC)' } });
    return null;
  }
}

/** AI category suggestions: hourly re-send of stale pending rows; daily re-send of budget-skipped rows + draft purge. */
export async function runCategorizeSweep(env: QueueEnvironment, budget: boolean, now = Date.now()) {
  const logger = loggerFor(env);
  try {
    if (budget) await purgeVideoSuggestJobs(env.SEARCH_DB as unknown as SearchDb | undefined, now);
    return await sweepCategorySuggestions(env.SEARCH_DB as unknown as SearchDb | undefined, env.MESSAGE_QUEUE, logger, { budget, now });
  } catch (error) {
    logger.error('[Categorize] Sweep failed', error);
    return null;
  }
}

export async function runScheduled(env: QueueEnvironment, now = Date.now()): Promise<number> {
  const logger = loggerFor(env);
  // AI moderation retention (Epic 28): 30-day translations, 12-month signals
  try {
    await purgeExpiredModerationData(env.REPORTS_DB, now);
  } catch (error) {
    logger.error('[Retention] Moderation retention failed', error);
  }
  // Erase tombstones (#1255): 30 days
  try {
    const purged = await purgeExpiredTombstones(env.REPORTS_DB, now);
    if (purged > 0) logger.info('[Retention] Expired erase tombstones deleted', { purged });
  } catch (error) {
    logger.error('[Retention] Erase tombstone retention failed', error);
  }
  // Admin history (#1253): 2 years
  if (env.SEARCH_DB) {
    try {
      const purged = await purgeExpiredAdminHistory(env.SEARCH_DB as never, now);
      if (purged.deletions || purged.jobs) logger.info('[Retention] Expired admin history deleted', purged);
    } catch (error) {
      logger.error('[Retention] Admin history retention failed', error);
    }
  }
  if (!env.NOTIFICATIONS_DB) {
    logger.warn('[Retention] NOTIFICATIONS_DB not bound; notification retention skipped');
    return 0;
  }
  try {
    const purged = await purgeExpiredDeadLetters(env.NOTIFICATIONS_DB, now);
    if (purged > 0) logger.info('[Retention] Expired dead letters deleted', { purged });
  } catch (error) {
    logger.error('[Retention] Dead-letter retention failed', error);
  }
  // Archive title refs (#1254): past the archive's retention
  try {
    const purged = await purgeExpiredTitleRefs(env.NOTIFICATIONS_DB, now);
    if (purged > 0) logger.info('[Retention] Expired archive title refs deleted', { purged });
  } catch (error) {
    logger.error('[Retention] Archive title ref retention failed', error);
  }
  try {
    const purged = await purgeExpiredReviewAlerts(env.NOTIFICATIONS_DB, now);
    if (purged > 0) logger.info('[Retention] Expired review alert timings deleted', { purged });
  } catch (error) {
    logger.error('[Retention] Review alert retention failed', error);
  }
  // Analytics counter dedupe markers (#1921): bounded PK-prefix delete (also runs hourly)
  await runAnalyticsDedupePurge(env, now);
  // Inbox read retention and per-user caps (wiki AUN-D1-SCALING D1-2): recently notified users only
  try {
    const trim = await trimNotificationInboxes(env.NOTIFICATIONS_DB, now);
    if (trim.deleted > 0 || !trim.caughtUp) logger.info('[Retention] Notification inboxes trimmed', { ...trim });
  } catch (error) {
    logger.error('[Retention] Notification inbox trim failed', error);
  }
  try {
    const deleted = await purgeExpiredNotifications(env.NOTIFICATIONS_DB, now);
    logger.info('[Retention] Expired notifications deleted', { deleted });
    return deleted;
  } catch (error) {
    logger.error('[Retention] Notification retention failed', error);
    return 0;
  }
}

/** The env of every event: a video written through it moves its index row, and with it ends what is kept of the video. */
function indexedEnv(env: QueueEnvironment, ctx: { waitUntil(p: Promise<unknown>): void } | undefined): QueueEnvironment {
  return withIndexedVideos(env, { queue: env?.MESSAGE_QUEUE as never, logger: loggerFor(env), waitUntil: ctx && ((promise) => ctx.waitUntil(promise)) });
}

export default withTenancy({
  async scheduled(controller: { cron?: string } | undefined, env: QueueEnvironment, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<void> {
    env = indexedEnv(env, ctx);
    if (controller?.cron === ROLLUP_IMPORT_CRON) {
      ctx.waitUntil(runRollupImport(env));
      ctx.waitUntil(runCategorizeSweep(env, false));
      ctx.waitUntil(runAnalyticsDedupePurge(env));
      ctx.waitUntil(runLakeKeyPurge(env, ctx as ExecutionContextLike));
      ctx.waitUntil(runCaptionHourly(env, ctx as ExecutionContextLike));
      ctx.waitUntil(resendImageResults(env as unknown as ResendEnv, ctx as ExecutionContextLike, loggerFor(env)).catch((error) => loggerFor(env).error('[Review] Saved image results not sent again', { error: error instanceof Error ? error.message : String(error) })));
      ctx.waitUntil(runXCapWake(env as unknown as SocialQueueEnv, ctx as ExecutionContextLike, loggerFor(env)));
      return;
    }
    ctx.waitUntil(runScheduled(env));
    ctx.waitUntil(runCategorizeSweep(env, true));
    ctx.waitUntil(runCaptionSpendRetention(env, ctx as ExecutionContextLike));
    // Quran Foundation Content Sync (AUN-CAPTIONS): the 7-day rule, then a queued sync
    ctx.waitUntil(runQuranDaily(env as unknown as QuranSyncEnv, ctx as ExecutionContextLike, loggerFor(env)).catch((error) => loggerFor(env).error('[Quran] Daily sync not queued', error)));
  },

  async queue(batch: MessageBatch<AlUmmahMessage>, env: QueueEnvironment, ctx?: ExecutionContextLike): Promise<void> {
    env = indexedEnv(env, ctx);
    const job = batchJob(batch);
    // The request that queued the (first) message: a failed job's Errors entry says where it started
    const origin = scrubOrigin((batch.messages[0]?.body as { origin?: unknown } | undefined)?.origin);
    try {
      await runWithErrorTrail({ job, ...(origin ? { origin } : {}), ...(ctx ? { ctx } : {}) }, () => withJobPokes(env, jobSourcesOf(batch), ctx, () => handleQueue(batch, env, ctx)));
    } catch (error) {
      // The whole batch failed (it is retried by the queue): flag it on the Errors page
      reportServerError('processor', env, ctx, error, { kind: 'unhandled', route: `queue:${batch.queue ?? 'unknown'}`, extra: { messages: batch.messages.length }, context: { job } });
      throw error;
    }
  },

  fetch: withErrorReporting<QueueEnvironment, ExecutionContextLike>('processor', (request, env, ctx) => handleFetch(request, indexedEnv(env, ctx), ctx), ownHostsOfEnv),
}, { brandSettings: savedSettingsFromSearchDb });

/** The databases whose job rows this batch's work changes (docs/admin/JOBS-DASHBOARD.md). Views, likes and the like have none. */
export function jobSourcesOf(batch: { queue?: string; messages: readonly { body: unknown }[] }): JobSourceDb[] {
  if (isDeadLetterQueue(batch.queue)) return [];
  const dbs = new Set<JobSourceDb>();
  for (const { body } of batch.messages) {
    const name = MessageType[(body as { type?: number } | null)?.type as number] as keyof typeof MESSAGE_PIPELINES | undefined;
    const pipeline = name && MESSAGE_PIPELINES[name];
    if (pipeline === 'captions' || pipeline === 'shorts' || pipeline === 'social' || name === 'CategorySuggest' || name === 'CategoryRelabel' || name === 'KidsCheck' || name === 'KidsCategorySync' || name === 'UserDataErased') dbs.add('search');
    else if (pipeline === 'review') dbs.add('reports');
  }
  return [...dbs];
}

async function handleQueue(batch: MessageBatch<AlUmmahMessage>, env: QueueEnvironment, ctx?: ExecutionContextLike): Promise<void> {
  const logger = loggerFor(env);
  const runStartedAt = Date.now();
  const inTime = <M extends { body: unknown; ack(): void; retry(options?: { delaySeconds?: number }): void }>(messages: unknown[], work: (one: M[]) => Promise<void>) =>
    whileInTime(messages as M[], runStartedAt, env.MESSAGE_QUEUE as never, logger, (message) => work([message]));
  // Dead-letter queues: alert + store for replay (see src/dlq). Checked first:
  // a DLQ batch must never be processed (and fail) again as a normal message.
  if (isDeadLetterQueue(batch.queue)) {
    const messages: typeof batch.messages = [];
    for (const message of batch.messages) if (!(await holdDeadReview(message, env as unknown as ReviewConsumerEnv, logger))) messages.push(message);
    await processDeadLetterBatch({ ...batch, messages }, env, logger, Date.now(), ctx);
    return;
  }
  // Review alerts for the Admin app (#1265): their own queue, one message per batch. Routed by
  // queue before any routing by message type, so a type that shares a value cannot take them
  if (batch.queue?.includes('review-alerts')) {
    await processReviewAlertBatch(batch, env, resolvePushProviders(env), logger);
    return;
  }
  // AI category suggestions ride on both the moderation queue (api-videos) and the
  // videos queue (admin-api, DLQ replays): routed by message type, never by queue
  const categorize = batch.messages.filter(isCategorizeMessage);
  if (categorize.length) {
    await inTime<CategorizeQueueMessage>(categorize, (one) => processCategorizeMessages(one, env as unknown as CategorizeEnv, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isCategorizeMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Tags suggested from a video's text ride on both queues too
  const suggest = batch.messages.filter(isVideoSuggestMessage);
  if (suggest.length) {
    await inTime<CategorizeQueueMessage>(suggest, (one) => processVideoSuggestMessages(one, env as unknown as SuggestTagsEnv, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isVideoSuggestMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // The kids check rides on both queues too
  const kids = batch.messages.filter(isKidsCheckMessage);
  if (kids.length) {
    await inTime<KidsCheckQueueMessage>(kids, (one) => processKidsCheckMessages(one, env as unknown as KidsCheckEnv, ctx, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isKidsCheckMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Suggested Shorts (AUN-SHORTS-SUGGEST) ride on the videos queue: the run row records the outcome
  const shorts = batch.messages.filter(isShortsSuggestMessage);
  if (shorts.length) {
    await processShortsSuggestMessages(shorts as unknown as ShortsSuggestQueueMessage[], env as unknown as ShortsSuggestEnv, logger, undefined, ctx, runStartedAt);
    batch = { ...batch, messages: batch.messages.filter((m) => !isShortsSuggestMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Quran Content Sync (AUN-CAPTIONS) rides on the videos queue: its own backoff, then the DLQ
  const quran = batch.messages.filter(isQuranSyncMessage);
  if (quran.length) {
    await processQuranSyncMessages(quran as unknown as QuranQueueMessage[], env as unknown as QuranSyncEnv, ctx, logger);
    batch = { ...batch, messages: batch.messages.filter((m) => !isQuranSyncMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // A claimed review transcript becoming a caption draft (#1296): its own retries, then the admin is flagged
  const claims = batch.messages.filter(isCaptionClaimMessage);
  if (claims.length) {
    await processCaptionClaimMessages(claims as unknown as CaptionClaimQueueMessage[], env as unknown as CaptionClaimEnv, ctx, logger);
    batch = { ...batch, messages: batch.messages.filter((m) => !isCaptionClaimMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Transcript search (AUN-CAPTIONS §5.10): a published caption track's passages, rebuilt from the stored file
  const transcripts = batch.messages.filter(isTranscriptIndexMessage);
  if (transcripts.length) {
    await processTranscriptIndexMessages(transcripts as unknown as TranscriptIndexQueueMessage[], env as unknown as TranscriptIndexEnv, ctx, logger);
    batch = { ...batch, messages: batch.messages.filter((m) => !isTranscriptIndexMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // The caption budget grew: wake the jobs sleeping until its reset, a person's first (captions/budget-resume.ts)
  const resumes = batch.messages.filter(isCaptionBudgetResumeMessage);
  if (resumes.length) {
    await processCaptionBudgetResumeMessages(resumes as unknown as CaptionResumeQueueMessage[], env as unknown as CaptionResumeEnv, ctx, logger);
    batch = { ...batch, messages: batch.messages.filter((m) => !isCaptionBudgetResumeMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // On-demand transcription (AUN-CAPTIONS §5.1): one audio chunk per delivery, then the draft
  const captionJobs = batch.messages.filter(isCaptionJobMessage);
  if (captionJobs.length) {
    await inTime<CaptionJobQueueMessage>(captionJobs, (one) => processCaptionJobMessages(one, env as unknown as CaptionJobEnv, ctx, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isCaptionJobMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Social auto-post (AUN-SOCIAL): planning and one delivery attempt per message, its own backoff, then the admin
  const social = batch.messages.filter(isSocialMessage);
  if (social.length) {
    await processSocialMessages(social as unknown as SocialQueueMessage[], env as unknown as SocialQueueEnv, ctx, logger);
    batch = { ...batch, messages: batch.messages.filter((m) => !isSocialMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Transcript translation (AUN-CAPTIONS §5.7): one cue batch per delivery, then the draft
  const translateJobs = batch.messages.filter(isCaptionTranslateMessage);
  if (translateJobs.length) {
    await inTime<CaptionTranslateQueueMessage>(translateJobs, (one) => processCaptionTranslateMessages(one, env as unknown as CaptionTranslateEnv, ctx, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isCaptionTranslateMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  // Viewer-side translated titles (AUN-CAPTIONS §5.9): written back to api-videos
  const metadataJobs = batch.messages.filter(isMetadataTranslateMessage);
  if (metadataJobs.length) {
    await inTime<MetadataTranslateQueueMessage>(metadataJobs, (one) => processMetadataTranslateMessages(one, env as unknown as InlineTranslateEnv, ctx, logger));
    batch = { ...batch, messages: batch.messages.filter((m) => !isMetadataTranslateMessage(m)) };
    if (batch.messages.length === 0) return;
  }
  if (batch.queue?.includes('moderation')) {
    await processModerationBatch(batch, env, logger);
    return;
  }

  // Analytics lake (wiki AUN-ANALYTICS-LAKE): the batch's analytics events go to R2 first; when that
  // fails, the analytics messages are retried before anything else happens to them (lake/ingest.ts)
  const lake = await ingestBatchToLake(batch.messages, env.ANALYTICS_LAKE, logger, {
    onUnwritten: ({ events, error }) =>
      reportNeedsAction('processor', env, ctx, {
        key: 'analytics-lake-write',
        source: 'queue',
        title: 'Analytics events not written to the lake',
        message: `${events} analytics messages were counted without their lake copy after repeated R2 write failures (${error}). The D1 counters are complete; the lake rebuild for those days will be short until the next reconciliation.`,
        extra: { events },
      }),
  });
  if (lake.remaining.length !== batch.messages.length) {
    batch = { ...batch, messages: lake.remaining };
    if (batch.messages.length === 0) return;
  }

  // One processor per batch: it collects the batch's analytics increments (flushed below)
  const processor = new MessageProcessor(logger, undefined, { batchCounters: true });
  const startedAt = Date.now();
  const retried: string[] = [];
  const deadLettered: string[] = [];
  const pendingFlush: QueueMessage<AlUmmahMessage>[] = [];

  await Promise.allSettled(
    batch.messages.map(async (message: QueueMessage<AlUmmahMessage>) => {
      const messageId = typeof message.body?.id === 'string' ? message.body.id : (message.id ?? 'unknown');
      try {
        const result = await processor.processMessage(message.body, env);

        if (!result.success) {
          if (result.shouldRetry) {
            // Retry the message (account erasure steps back off; contact/erase.ts)
            retried.push(messageId);
            const delaySeconds = erasureRetryDelaySeconds(message.body?.type, message.attempts ?? 1, ERASURE_TYPES);
            if (delaySeconds) message.retry({ delaySeconds });
            else message.retry();
          } else {
            deadLettered.push(messageId);
            logger.error('[Queue] Message failed for good; sending to DLQ', {
              messageId,
              type: message.body?.type,
              queue: batch.queue,
              reason: result.error,
              retryCount: message.body?.retryCount ?? 0,
            });
            if (env.DLQ && typeof env.DLQ.send === 'function') {
              await env.DLQ.send({
                ...message.body,
                retryCount: (message.body?.retryCount || 0) + 1,
                failureReason: result.error || 'Unknown error',
                failedAt: result.processedAt,
              });
            } else {
              logger.warn('[Queue] DLQ not configured; message acknowledged without DLQ', { messageId: messageId });
            }
            message.ack();
          }
        } else if (processor.isPendingCounterFlush(messageId)) {
          // Defer ack until flushCounters commits so a D1 failure retries instead of losing counts (#1921)
          pendingFlush.push(message);
        } else {
          message.ack();
        }
      } catch (error) {
        retried.push(messageId);
        logger.error('[Queue] Unexpected error processing message; retrying', {
          messageId,
          type: message.body?.type,
          queue: batch.queue,
          error,
        });
        const delaySeconds = erasureRetryDelaySeconds(message.body?.type, message.attempts ?? 1, ERASURE_TYPES);
        if (delaySeconds) message.retry({ delaySeconds });
        else message.retry();
      }
    })
  );

  await processor.flushArchive(env);

  // One atomic D1 transaction for the whole batch's analytics increments, dedupe markers and viewers.
  // Only acknowledge counter-bearing messages once the transaction commits; on failure, retry them
  // so Cloudflare Queues redelivers (up to max_retries, then routes to al-ummah-now-dlq).
  try {
    await processor.flushCounters(env);
    for (const message of pendingFlush) message.ack();
  } catch (error) {
    logger.error('[Queue] Analytics counter flush failed; retrying affected messages', {
      queue: batch.queue,
      messages: pendingFlush.length,
      error: error instanceof Error ? error.message : String(error),
    });
    for (const message of pendingFlush) {
      retried.push(message.body.id);
      const delaySeconds = analyticsFlushRetryDelaySeconds(message.attempts ?? 1);
      if (delaySeconds) message.retry({ delaySeconds });
      else message.retry();
    }
  }

  // One summary line per batch (info at stage and below; warn when messages were retried or it was slow)
  logger.job({
    job: 'queue-batch',
    queue: batch.queue,
    outcome: retried.length ? 'retry' : 'ok',
    messages: batch.messages.length,
    retried: retried.length,
    deadLettered: deadLettered.length,
    retriedIds: retried.length ? retried.slice(0, 20) : undefined,
    durationMs: Date.now() - startedAt,
  });
}

async function handleFetch(request: Request, env: QueueEnvironment, ctx?: ExecutionContextLike): Promise<Response> {
  const logger = loggerFor(env);
  const url = new URL(request.url);
  
  logger.debug(`Received ${request.method} request to ${url.pathname}`);
  
  // Dead letters (see src/dlq): GET /dlq lists, POST /dlq/replay {"id"} re-sends one.
  if (url.pathname === '/dlq' || url.pathname === '/dlq/replay' || url.pathname === '/dlq/describe') {
    return handleDeadLetterRequest(request, url, env, logger, ctx);
  }

  // Quran Content Sync now (the Errors page's "Sync now"): queued, never run in the request
  if (url.pathname === '/internal/quran/sync') {
    return handleQuranSyncRequest(request, env, logger);
  }

  // Admin devices and review timings for admin-api (src/review-alerts/internal.ts)
  if (url.pathname.startsWith('/internal/review-alerts/') || url.pathname.startsWith('/internal/push-devices')) {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    return handleReviewAlertsInternal(request, url, env, logger);
  }

  // One Admin app alert to one staff member, for admin-api (src/staff-alerts.ts)
  if (url.pathname === '/internal/staff-alerts') {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    return handleStaffAlert(request, env, resolvePushProviders(env), logger);
  }

  // Inline title/description translation for api-videos' Translate button (AUN-CAPTIONS §5.8)
  if (url.pathname === '/internal/translate') {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    return handleInternalTranslate(request, env as unknown as InlineTranslateEnv, logger, ctx);
  }

  // A saved image check result the videos API never took, sent again (the Errors page's Retry)
  if (url.pathname === IMAGE_RESEND_PATH) {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    return handleImageResend(request, env as unknown as ResendEnv, logger);
  }

  // A caption claim that gave up, queued again (the Errors page's "Try again")
  if (url.pathname === '/internal/captions/claim') {
    return handleCaptionClaimRequest(request, env, logger);
  }

  // The daily caption budget item's "Check again": counts the backlog again, never starts a job early
  if (url.pathname === CAPTION_BUDGET_CHECK_PATH) {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    return checkCaptionBudget(env as unknown as CaptionBudgetNoticeEnv, ctx, logger);
  }

  // The "waiting caption jobs could not be woken" item's Retry: queues the wake again
  if (url.pathname === CAPTION_BUDGET_RESUME_PATH) {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    return requestCaptionBudgetResume(env as unknown as CaptionResumeEnv);
  }

  if (url.pathname === '/internal/search/transcript') {
    return handleTranscriptIndexRequest(request, env, logger);
  }

  // "Kids check failed" on the Errors page: check the video again
  if (url.pathname === KIDS_CHECK_RETRY_PATH) {
    if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    return handleKidsCheckRetry(request, env);
  }

  // Health check endpoint
  if (url.pathname === '/health') {
    logger.debug('Health check requested');
    
    try {
      // Perform basic health checks
      const healthStatus = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        environment: env.ENVIRONMENT,
        version: '1.0.0', // Could be read from package.json
        dependencies: {
          r2: await checkR2Health(env),
          queue: await checkQueueHealth(),
          dlq: await checkDLQHealth(),
        }
      };

      // Determine overall health based on dependencies
      const allHealthy = Object.values(healthStatus.dependencies).every(dep => dep.status === 'healthy');
      if (!allHealthy) {
        healthStatus.status = 'degraded';
      }

      return new Response(JSON.stringify(healthStatus), {
        status: allHealthy ? 200 : 503,
        headers: { 'content-type': 'application/json' },
      });
    } catch (error) {
      logger.error('Health check failed', error);
      return new Response(JSON.stringify({
        status: 'unhealthy',
        timestamp: new Date().toISOString(),
        environment: env.ENVIRONMENT,
        error: 'Health check failed',
      }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
  }

  // Everything else is for our own Workers (service bindings)
  if (!(await isInternalCaller(request, env))) return json({ error: 'Unauthorized' }, 401);

  // #1928: QA can measure the billed writes of one 1,000-row purge chunk.
  if (url.pathname === '/internal/qa/analytics-dedupe/purge' && env.ENVIRONMENT === 'qa') {
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (!env.NOTIFICATIONS_DB) return json({ error: 'NOTIFICATIONS_DB not bound' }, 503);
    try {
      const result = await purgeExpiredAnalyticsDedupe(env.NOTIFICATIONS_DB, Date.now(), { maxRounds: 1 });
      logger.info('[Retention] QA analytics dedupe purge chunk', { ...result });
      return json(result);
    } catch (error) {
      logger.error('[Retention] QA analytics dedupe purge failed', error);
      return json({ error: 'Analytics dedupe purge failed' }, 500);
    }
  }

  // Queue status endpoint
  if (url.pathname === '/queue/status') {
    logger.debug('Queue status requested');
    
    try {
      // Get queue metrics from Cloudflare GraphQL Analytics API
      // To implement actual metrics, you would need to:
      // 1. Add Cloudflare API token to environment variables
      // 2. Make GraphQL queries to https://api.cloudflare.com/client/v4/graphql
      // 3. Query the following datasets:
      //    - queuesBacklogAdaptiveGroups (backlog metrics)
      //    - queueConsumerMetricsAdaptiveGroups (consumer concurrency)  
      //    - queueMessageOperationsAdaptiveGroups (operations metrics)
      // Note: Actual implementation would require GraphQL API calls to Cloudflare Analytics
      const queueMetrics = {
        status: 'active',
        environment: env.ENVIRONMENT,
        timestamp: new Date().toISOString(),
        metrics: {
          // Backlog metrics (from queuesBacklogAdaptiveGroups dataset)
          backlog: {
            messages: 'requires_analytics_api_access',
            bytes: 'requires_analytics_api_access',
          },
          // Consumer metrics (from queueConsumerMetricsAdaptiveGroups dataset)
          consumer: {
            averageConcurrency: 'requires_analytics_api_access',
          },
          // Message operations (from queueMessageOperationsAdaptiveGroups dataset)
          operations: {
            totalBillableOperations: 'requires_analytics_api_access',
            totalBytes: 'requires_analytics_api_access',
            averageLagTime: 'requires_analytics_api_access', // ms between write and consume
            averageRetries: 'requires_analytics_api_access',
            maxMessageSize: 'requires_analytics_api_access',
          },
          // Additional operational metrics
          lastUpdated: new Date().toISOString(),
          note: 'Metrics require Cloudflare GraphQL Analytics API integration',
        },
        health: {
          queueAccessible: true,
          r2Accessible: true,
          dlqAccessible: true,
        },
        // Links to Cloudflare documentation for implementing metrics
        documentation: {
          metricsAPI: 'https://developers.cloudflare.com/queues/observability/metrics/',
          graphqlAPI: 'https://developers.cloudflare.com/analytics/graphql-api/',
        }
      };

      return new Response(JSON.stringify(queueMetrics), {
        headers: { 'content-type': 'application/json' },
      });
    } catch (error) {
      logger.error('Failed to get queue status', error);
      return new Response(JSON.stringify({
        status: 'error',
        environment: env.ENVIRONMENT,
        timestamp: new Date().toISOString(),
        error: 'Failed to retrieve queue metrics',
      }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
  }

  // Default response for unknown endpoints
  logger.warn(`Unknown endpoint requested: ${url.pathname}`);
  return new Response(JSON.stringify({
    error: 'Not Found',
    message: 'Available endpoints: /health, /queue/status, /dlq, /dlq/replay',
  }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}
