/**
 * Queue handling for the kids check and for a category's kids switch.
 *
 * KidsCheck arrives on the moderation queue (api-videos) or the videos queue (admin-api, this Worker, a DLQ
 * replay) and is routed by type. Retries back off (30 s, 60 s, 120 s). A check that gave up after an outage is `failed`
 * in the admin list and on the Errors page with Retry; when even that cannot be recorded the message goes to the DLQ.
 */
import type { Logger } from '@al-ummah/logger';
import {
  MessageType,
  kidsCheckNeedsActionKey,
  loadVideoCategories,
  r2Version,
  reportNeedsAction,
  requeueKidsCheck,
  resolveNeedsAction,
  sendDueKidsChecks,
  syncSearchDocument,
  type ErrorReporterEnv,
  type ExecutionContextLike,
  type KidsCategorySyncPayload,
  type SearchDb,
} from '@al-ummah/shared-types';
import type { AlUmmahMessage, QueueEnvironment } from '../types';
import { closeKidsCheckItem, repairOrThrow } from '../handlers/search-index';
import { handleKidsCheck, isKidsCheckPayload, type KidsCheckEnv } from './job';

/** Matches max_retries of the moderation and videos consumers in the wrangler configs. */
export const KIDS_CHECK_MAX_RETRIES = 3;
export const KIDS_CHECK_RETRY_PATH = '/internal/kids-check/retry';
/** Videos read again per delivery when a category's kids switch changes. */
export const KIDS_CATEGORY_PAGE = 25;

export const kidsRetryDelaySeconds = (attempts: number): number => Math.min(600, 30 * 2 ** Math.max(0, attempts - 1));

export interface KidsCheckQueueMessage {
  id?: string;
  body: { id?: string; type?: number; payload?: unknown };
  attempts?: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
}

export function isKidsCheckMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.KidsCheck;
}

export async function processKidsCheckMessages(messages: KidsCheckQueueMessage[], env: KidsCheckEnv & ErrorReporterEnv, ctx: ExecutionContextLike | undefined, logger: Logger): Promise<void> {
  for (const message of messages) {
    const payload = message.body?.payload;
    if (!isKidsCheckPayload(payload)) {
      logger.warn('[KidsCheck] Invalid message dropped', { id: message.body?.id });
      message.ack();
      continue;
    }
    const { videoId } = payload;
    const attempts = message.attempts ?? 1;
    try {
      const outcome = await handleKidsCheck(payload, env, logger, { lastAttempt: attempts > KIDS_CHECK_MAX_RETRIES, attempt: attempts });
      if (outcome.status === 'retry') {
        logger.warn('[KidsCheck] Check failed; retrying', { videoId, attempts, error: outcome.error });
        message.retry({ delaySeconds: kidsRetryDelaySeconds(attempts) });
        continue;
      }
      if (outcome.status === 'failed') {
        logger.error('[KidsCheck] Check gave up; flagged for an admin', { videoId, attempts, error: outcome.error });
        reportNeedsAction('processor', env, ctx, {
          key: kidsCheckNeedsActionKey(videoId),
          source: 'ai',
          title: 'Kids check failed',
          message: outcome.error,
          itemType: 'video',
          itemId: videoId,
          itemUrl: `/moderation/review/kids/${encodeURIComponent(videoId)}`,
          retry: { kind: 'service', service: 'processor', path: KIDS_CHECK_RETRY_PATH, body: { videoId } },
          retryLabel: 'Check again',
          extra: { attempts },
        });
      } else if (outcome.result !== 'transcript' && outcome.result !== 'budget' && outcome.result !== 'off' && outcome.result !== 'unconfigured') {
        resolveNeedsAction(env, ctx, [kidsCheckNeedsActionKey(videoId)]);
      }
      message.ack();
    } catch (error) {
      // D1 or R2 failed before the row could say so: the queue retries, then the DLQ keeps and flags it
      logger.error('[KidsCheck] Job failed', { videoId, attempts, error: error instanceof Error ? error.message : String(error) });
      message.retry({ delaySeconds: kidsRetryDelaySeconds(attempts) });
    }
  }
}

/** Retry on the Errors page: the same content is checked again. */
export async function handleKidsCheckRetry(request: Request, env: QueueEnvironment): Promise<Response> {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const body = (await request.json().catch(() => null)) as unknown;
  if (!isKidsCheckPayload(body)) return reply({ error: 'videoId is required' }, 400);
  const db = env.SEARCH_DB as unknown as SearchDb | undefined;
  if (!db || !env.MESSAGE_QUEUE) return reply({ error: 'Not configured' }, 503);
  if (!(await requeueKidsCheck(db, body.videoId))) return reply({ success: true, result: 'The video is no longer for kids' });
  await sendDueKidsChecks(db, env.MESSAGE_QUEUE as never, { videoId: body.videoId });
  return reply({ success: true, result: 'Queued' });
}

export function isKidsCategorySyncPayload(value: unknown): value is KidsCategorySyncPayload {
  const p = value as KidsCategorySyncPayload | null;
  return !!p && typeof p.category === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(p.category) && (p.afterRowid === undefined || Number.isInteger(p.afterRowid));
}

/**
 * A category's kids switch changed: each of its videos is read again and re-indexed, which opens or closes its
 * check. One page per delivery, the next queued; a page done twice changes nothing.
 */
export async function handleKidsCategorySync(message: AlUmmahMessage, env: QueueEnvironment, logger: Logger): Promise<void> {
  const payload = message.payload as unknown;
  if (!isKidsCategorySyncPayload(payload)) throw new Error('KidsCategorySync message missing required field: category');
  const db = env.SEARCH_DB as unknown as SearchDb | undefined;
  const bucket = env.videos as KidsCheckEnv['videos'];
  if (!db || !bucket) {
    logger.warn('[KidsCheck] SEARCH_DB or the videos bucket is not bound; category not re-indexed', { category: payload.category });
    return;
  }
  // The switch as it is now: this isolate's copy may be from before the change
  await loadVideoCategories(db, { force: true });
  let after: number | null = payload.afterRowid ?? 0;
  while (after !== null) {
    const page: { results?: Array<{ r: number; id: string }> } = await db
      .prepare(`SELECT rowid AS r, id FROM search_videos WHERE category = ? AND rowid > ? ORDER BY rowid LIMIT ${KIDS_CATEGORY_PAGE}`)
      .bind(payload.category, after)
      .all<{ r: number; id: string }>();
    const rows = page.results ?? [];
    for (const { id } of rows) {
      const object = await bucket.get(id);
      const version = r2Version(object) ?? Date.now();
      try {
        await syncSearchDocument(db, 'video', id, object ? JSON.parse(await object.text()) : null, { version, onFailedKidsCheckClosed: () => closeKidsCheckItem(env, id) });
      } catch (error) {
        await repairOrThrow(db, { entity: 'video', id, reason: 'search-write' }, error, logger);
      }
    }
    if (env.MESSAGE_QUEUE) await sendDueKidsChecks(db, env.MESSAGE_QUEUE as never, { limit: 100 });
    logger.debug('[KidsCheck] Category page re-indexed', { category: payload.category, videos: rows.length });
    after = rows.length === KIDS_CATEGORY_PAGE ? Number(rows[rows.length - 1]!.r) : null;
    if (after !== null && env.MESSAGE_QUEUE) {
      const next: KidsCategorySyncPayload = { category: payload.category, afterRowid: after };
      await env.MESSAGE_QUEUE.send({ ...message, id: crypto.randomUUID(), type: MessageType.KidsCategorySync, payload: next as never, timestamp: new Date().toISOString() });
      return;
    }
  }
}
