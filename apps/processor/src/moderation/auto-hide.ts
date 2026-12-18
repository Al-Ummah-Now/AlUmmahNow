/**
 * Enforced AI hide (spec M2): spam, and charity scams from low-trust authors, above the admin's threshold
 * in `enforce` mode. Applied the same way a reviewer's Hide is, so the reviewer's one-click Restore undoes it:
 *  - video comment: the reversible moderation hold in the video JSON (status 'held', heldBy 'moderation',
 *    shared-types applyModerationHold, written conditionally on the etag), as admin-api's setCommentHidden;
 *  - live chat message: api-videos' POST /internal/admin/live-moderation 'removed', as the reviewer's Hide.
 *
 * The scan queues a ModerationAutoHide message on the videos queue (retries, then the DLQ, which the admin
 * Errors page lists with Retry). A hide that a person has already overruled (restored, or disagreed with
 * the AI) is never applied, so a late retry or replay cannot undo their decision.
 */
import type { Logger } from '@al-ummah/logger';
import {
  AI_AUTO_HIDE_SURFACES,
  AI_MODERATION_ACTOR,
  applyModerationHold,
  isInternalVideoKey,
  type D1Database,
  type ModerationAutoHidePayload,
  type ModerationHoldComment,
} from '@al-ummah/shared-types';
import { MessageType, type AlUmmahMessage } from '../types';

export interface AutoHideEnv {
  REPORTS_DB: D1Database;
  /** Video JSON (api-videos' bucket) */
  videos?: unknown;
  /** api-videos (service binding), for live chat */
  VIDEOS?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  INTERNAL_API_KEY?: string | { get: () => Promise<string> };
  MESSAGE_QUEUE?: { send: (message: AlUmmahMessage) => Promise<void> };
}

interface CasBucket {
  get(key: string): Promise<{ etag: string; text(): Promise<string> } | null>;
  put(key: string, value: string, options?: unknown): Promise<unknown>;
}

export type AutoHideOutcome = 'hidden' | 'already_hidden' | 'missing' | 'overruled' | 'unsupported';

const CAS_ATTEMPTS = 8;

export function isAutoHidePayload(value: unknown): value is ModerationAutoHidePayload {
  const p = value as Partial<ModerationAutoHidePayload> | null;
  return (
    !!p && typeof p === 'object' && typeof p.signalId === 'string' && !!p.signalId && typeof p.subjectId === 'string' && !!p.subjectId &&
    typeof p.parentId === 'string' && !!p.parentId && (AI_AUTO_HIDE_SURFACES as readonly string[]).includes(p.surface as string)
  );
}

export function autoHideMessage(payload: ModerationAutoHidePayload, now = Date.now()): AlUmmahMessage {
  return { id: `autohide:${payload.signalId}`, type: MessageType.ModerationAutoHide, timestamp: new Date(now).toISOString(), payload: { ...payload } };
}

/** Whether a person has already decided against hiding (restored it, or disagreed with the AI). */
async function overruled(db: D1Database, signalId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT review_status, handled_action FROM moderation_signals WHERE id = ?')
    .bind(signalId)
    .first<{ review_status: string | null; handled_action: string | null }>();
  if (!row) return true;
  return row.handled_action === 'restore' || row.review_status === 'disagreed';
}

async function hideVideoComment(bucket: CasBucket, videoId: string, commentId: string): Promise<'hidden' | 'already_hidden' | 'missing'> {
  if (isInternalVideoKey(videoId)) return 'missing';
  for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt++) {
    const object = await bucket.get(videoId);
    if (!object) return 'missing';
    const video = JSON.parse(await object.text()) as { comments?: ModerationHoldComment[] };
    const changed = applyModerationHold(video.comments ?? [], commentId, true);
    if (changed === 'missing') return 'missing';
    if (!changed) return 'already_hidden';
    // Conditional on the etag read: a comment posted or edited meanwhile is kept (SCALABILITY-AUDIT AA-2)
    const written = await bucket.put(videoId, JSON.stringify(video), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } });
    if (written !== null) return 'hidden';
  }
  throw new Error(`Concurrent updates to video ${videoId}: gave up after ${CAS_ATTEMPTS} attempts`);
}

async function secret(binding: AutoHideEnv['INTERNAL_API_KEY']): Promise<string> {
  const key = typeof binding === 'string' ? binding : await binding?.get();
  if (!key) throw new Error('INTERNAL_API_KEY is not configured');
  return key;
}

async function hideLiveChat(env: AutoHideEnv, messageId: string): Promise<'hidden' | 'already_hidden' | 'missing'> {
  if (!env.VIDEOS) throw new Error('VIDEOS service binding missing');
  const res = await env.VIDEOS.fetch('https://videos.internal/internal/admin/live-moderation', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': await secret(env.INTERNAL_API_KEY), 'X-Admin-Actor': AI_MODERATION_ACTOR },
    body: JSON.stringify({ entityType: 'live_chat', entityId: messageId, action: 'removed' }),
  });
  if (!res.ok) throw new Error(`api-videos answered ${res.status}`);
  const body = (await res.json().catch(() => null)) as { result?: { found?: boolean; changed?: boolean } } | null;
  if (!body?.result?.found) return 'missing';
  return body.result.changed ? 'hidden' : 'already_hidden';
}

/** Applies one enforced AI hide. Throws on a transient failure (the queue retries, then the DLQ). */
export async function applyAutoHide(env: AutoHideEnv, payload: ModerationAutoHidePayload, logger: Logger): Promise<AutoHideOutcome> {
  if (await overruled(env.REPORTS_DB, payload.signalId)) {
    logger.info('[Moderation] Auto-hide skipped: a person already decided', { signalId: payload.signalId, subjectId: payload.subjectId });
    return 'overruled';
  }
  let outcome: AutoHideOutcome;
  if (payload.surface === 'video_comment') {
    if (!env.videos) throw new Error('videos bucket binding missing');
    outcome = await hideVideoComment(env.videos as CasBucket, payload.parentId, payload.subjectId);
  } else if (payload.surface === 'live_chat') {
    outcome = await hideLiveChat(env, payload.subjectId);
  } else {
    outcome = 'unsupported';
  }
  logger.info('[Moderation] Auto-hide applied', { signalId: payload.signalId, surface: payload.surface, subjectId: payload.subjectId, outcome });
  return outcome;
}

/**
 * Queues the hide on the videos queue. Without a producer binding (local dev), or when the send fails,
 * it is applied inline; if that fails too the signal stays in the review queue as a hide to check.
 */
export async function queueAutoHide(env: AutoHideEnv, payload: ModerationAutoHidePayload, logger: Logger, now = Date.now()): Promise<'queued' | AutoHideOutcome | 'failed'> {
  if (env.MESSAGE_QUEUE) {
    try {
      await env.MESSAGE_QUEUE.send(autoHideMessage(payload, now));
      return 'queued';
    } catch (error) {
      logger.warn('[Moderation] Auto-hide could not be queued, applying inline', { signalId: payload.signalId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  try {
    return await applyAutoHide(env, payload, logger);
  } catch (error) {
    logger.error('[Moderation] Auto-hide failed; the item stays in the review queue', { signalId: payload.signalId, subjectId: payload.subjectId, error: error instanceof Error ? error.message : String(error) });
    return 'failed';
  }
}
