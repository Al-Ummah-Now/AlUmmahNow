/**
 * Image results the videos API never took (docs/specs/VIDEO-REVIEW.md §8). The check is over and its result is saved,
 * but the post or picture still waits: every hour the saved result is sent again, the way the check itself sends it.
 * The videos API applies it only while the subject waits for this very check. One that keeps failing is on the Errors
 * page, whose Retry sends that one now. Results about anything under a child safety case are left alone, unlogged.
 */
import type { Logger } from '@al-ummah/logger';
import { noCaseAboutReviewSql, reportNeedsAction, shownPostText, type ErrorReporterEnv, type ExecutionContextLike, type ImageReviewSubject, type ReviewRouting } from '@al-ummah/shared-types';
import { alertReviewers, sendImageResult, type ReviewConsumerEnv } from './consumer';
import { settleImageResult } from './store';

/** The queue's own tries, the dead-letter queue's included, are over by then */
export const RESEND_AFTER_MS = 45 * 60_000;
export const RESEND_BATCH = 50;
/** Hourly rounds that fail before it is on the Errors page, and again once a day after that */
export const RESEND_ROUNDS = 3;
const REPORT_AGAIN_ROUNDS = 24;
export const IMAGE_RESEND_PATH = '/internal/review/images/resend';

export type ResendEnv = ReviewConsumerEnv & ErrorReporterEnv & { community_posts?: { get(key: string): Promise<{ json<T = unknown>(): Promise<T> } | null> } };

/** As idx_content_reviews_unsettled has it, word for word: SQLite takes a partial index only then */
const UNSETTLED = `r.result_settled_at IS NULL AND r.decided_at IS NULL AND r.checked_at IS NOT NULL AND r.status IN ('approved', 'in_review')
  AND r.subject_type IN ('post', 'avatar', 'banner', 'profile_picture', 'profile_banner', 'channel_design')`;

interface SavedResult {
  id: string;
  subject_type: ImageReviewSubject;
  subject_id: string;
  route: ReviewRouting['route'];
  hold_cause: NonNullable<ReviewRouting['holdCause']> | null;
  escalate: number;
  result_attempts: number;
}

/** The item of a result that is not taken: the dead-lettered check and the hourly rounds share it. */
export function reportImageResult(env: ErrorReporterEnv, ctx: ExecutionContextLike | undefined, reviewId: string, message: string): void {
  reportNeedsAction('processor', env, ctx, {
    key: `review-image-result:${reviewId}`.slice(0, 160),
    source: 'queue',
    title: 'Image check result not applied',
    message,
    itemType: 'review',
    itemId: reviewId,
    itemUrl: `/moderation/review/${encodeURIComponent(reviewId)}`,
    retry: { kind: 'service', service: 'processor', path: IMAGE_RESEND_PATH, body: { reviewId } },
    retryLabel: 'Retry',
  });
}

async function alertTitle(env: ResendEnv, r: SavedResult): Promise<string> {
  if (r.subject_type !== 'post') return r.subject_type;
  const post = await env.community_posts?.get(`posts/${r.subject_id}.json`).then((o) => o?.json<{ title?: string | null; content?: string | null }>()).catch(() => null);
  return String(post?.title || shownPostText(post?.content ?? '') || 'post').slice(0, 120);
}

/** Sends one saved result. False: nothing waits for it, or it is not this step's to send. Throws when it was not taken. */
async function resend(env: ResendEnv, id: string, logger: Logger): Promise<boolean> {
  const db = env.REPORTS_DB;
  // Read right before it is sent: a person may have decided, or a case may have been opened, since the list was made
  const r = await db
    .prepare(`SELECT r.id, r.subject_type, r.subject_id, r.route, r.hold_cause, r.escalate, r.result_attempts FROM content_reviews r WHERE r.id = ? AND r.route IS NOT NULL AND ${UNSETTLED} AND ${noCaseAboutReviewSql('r')}`)
    .bind(id)
    .first<SavedResult>();
  if (!r) return false;
  try {
    const sent = await sendImageResult(env, { subject: r.subject_type, subjectId: r.subject_id, reviewId: r.id, result: r.route }, logger);
    // After a round of ours that failed half way, the subject may be held already with nobody told
    if (r.route === 'hold' && (sent === 'applied' || (sent === 'unchanged' && r.result_attempts > 0))) {
      await alertReviewers(env, { videoId: r.subject_id, reviewId: r.id }, { escalate: !!r.escalate, ...(r.hold_cause ? { holdCause: r.hold_cause } : {}) }, await alertTitle(env, r), logger);
    }
    await settleImageResult(db, r.id, new Date());
    if (sent === 'applied') logger.info('[Review] Saved image result applied late', { subject: r.subject_type, subjectId: r.subject_id, reviewId: r.id, route: r.route });
    return sent === 'applied';
  } catch (error) {
    await db.prepare('UPDATE content_reviews SET result_attempts = result_attempts + 1 WHERE id = ?').bind(r.id).run();
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { rounds: r.result_attempts + 1 });
  }
}

/** The hourly step: a small batch, one after the other. */
export async function resendImageResults(env: ResendEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<{ applied: number; failed: number }> {
  const out = { applied: 0, failed: 0 };
  const due = await env.REPORTS_DB
    .prepare(`SELECT r.id FROM content_reviews r INDEXED BY idx_content_reviews_unsettled WHERE ${UNSETTLED} AND r.checked_at < ? AND ${noCaseAboutReviewSql('r')} ORDER BY r.result_attempts, r.checked_at LIMIT ?`)
    .bind(new Date(now - RESEND_AFTER_MS).toISOString(), RESEND_BATCH)
    .all<{ id: string }>();
  for (const { id } of due.results ?? []) {
    try {
      if (await resend(env, id, logger)) out.applied++;
    } catch (error) {
      out.failed++;
      const reason = error instanceof Error ? error.message : String(error);
      const rounds = (error as { rounds?: number }).rounds ?? 0;
      logger.warn('[Review] Saved image result not taken; tried again next hour', { reviewId: id, rounds, error: reason });
      if (rounds >= RESEND_ROUNDS && (rounds - RESEND_ROUNDS) % REPORT_AGAIN_ROUNDS === 0) {
        reportImageResult(env, ctx, id, `The check is done, but its result could not be applied (${reason.slice(0, 200)}). It is sent again every hour; Retry sends it now.`);
      }
    }
  }
  return out;
}

/** POST /internal/review/images/resend {"reviewId"}: the Errors page's Retry. */
export async function handleImageResend(request: Request, env: ResendEnv, logger: Logger): Promise<Response> {
  if (request.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  const { reviewId } = ((await request.json().catch(() => null)) ?? {}) as { reviewId?: unknown };
  if (typeof reviewId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reviewId)) return Response.json({ error: 'reviewId is required' }, { status: 400 });
  const row = await env.REPORTS_DB.prepare('SELECT checked_at, decided_at FROM content_reviews WHERE id = ?').bind(reviewId).first<{ checked_at: string | null; decided_at: string | null }>();
  if (!row) return Response.json({ error: 'No such review' }, { status: 404 });
  if (!row.checked_at && !row.decided_at) return Response.json({ error: 'The check has no result yet' }, { status: 409 });
  try {
    return Response.json({ applied: await resend(env, reviewId, logger) });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 });
  }
}
