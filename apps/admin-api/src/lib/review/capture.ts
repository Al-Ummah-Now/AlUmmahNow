/**
 * Screen capture in the native Admin apps (wiki AUN-ADMIN-NATIVE, "Audit"): a screenshot, or a screen recording that
 * starts or stops, while the review queue is open. The apps send it once, without a time or an event id:
 *
 *   { event: 'screenshot' | 'recording_started' | 'recording_stopped', installId, reviewId? }
 *
 * iPhone, iPad, Mac and Android leave `reviewId` out when no review is open; Windows sends null.
 *
 * Stored in admin_audit_log, on the video (or other subject) of the review.
 */
import { isSuperAdmin, type D1Database } from '@al-ummah/shared-types';
import { auditOriginJson } from '../request-origin';
import { noCaseAboutReviewSql } from '../csam';
import { ReviewError, type Reviewer } from './queue';

export const CAPTURE_EVENTS = ['screenshot', 'recording_started', 'recording_stopped'] as const;
export type CaptureEvent = (typeof CAPTURE_EVENTS)[number];

/** The same event again within this time is the same one, sent twice: a retry after a lost answer. */
export const CAPTURE_REPEAT_MS = 10_000;
/** Events one person can record in an hour. */
export const CAPTURES_PER_HOUR = 120;

const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/;
const REVIEW_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FIELDS = new Set(['event', 'installId', 'reviewId']);

export interface CaptureInput {
  event: CaptureEvent;
  installId: string;
  reviewId: string | null;
}

/** The body the apps send, or a 400. */
export function parseCapture(body: unknown): CaptureInput {
  const bad = (message: string) => new ReviewError(400, 'invalid_request', message);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('A JSON object is required');
  const { event, installId, reviewId = null } = body as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => !FIELDS.has(key));
  if (unknown !== undefined) throw bad('Only event, installId and reviewId are accepted');
  if (!(CAPTURE_EVENTS as readonly unknown[]).includes(event)) throw bad(`event must be one of ${CAPTURE_EVENTS.join(', ')}`);
  if (typeof installId !== 'string' || !INSTALL_ID.test(installId)) throw bad('installId is required');
  if (reviewId === null) return { event: event as CaptureEvent, installId, reviewId: null };
  if (typeof reviewId !== 'string' || !REVIEW_ID.test(reviewId)) throw bad('reviewId must be the id of a review');
  return { event: event as CaptureEvent, installId, reviewId };
}

/**
 * Records the event, once. The review must exist for this person, but one they escalated a moment ago still counts:
 * it can be on their screen.
 */
export async function recordCapture(db: D1Database, reviewer: Reviewer, input: CaptureInput, now = new Date()): Promise<{ recorded: true }> {
  let target = { type: 'review_queue', id: '' };
  if (input.reviewId) {
    const row = await db
      .prepare(`SELECT r.subject_type, r.subject_id FROM content_reviews r WHERE r.id = ?${isSuperAdmin(reviewer.roles) ? '' : ` AND ${noCaseAboutReviewSql('r')}`}`)
      .bind(input.reviewId)
      .first<{ subject_type: string; subject_id: string }>();
    if (!row) throw new ReviewError(404, 'not_found', 'Review not found');
    target = { type: row.subject_type, id: row.subject_id };
  }
  const action = `review_capture.${input.event}`;
  const metadata = JSON.stringify({ installId: input.installId, ...(input.reviewId ? { reviewId: input.reviewId } : {}) });
  const since = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const repeat = {
    sql: 'SELECT 1 FROM admin_audit_log WHERE actor_id = ? AND created_at > ? AND action = ? AND metadata = ?',
    params: [reviewer.id, since(CAPTURE_REPEAT_MS), action, metadata],
  };
  // One statement, so two copies of a request that arrive together cannot both be stored
  const res = await db
    .prepare(
      `INSERT INTO admin_audit_log (id, actor_id, actor_email, action, target_type, target_id, metadata, created_at, origin)
       SELECT ?, ?, NULL, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (${repeat.sql})
         AND (SELECT COUNT(*) FROM admin_audit_log WHERE actor_id = ? AND created_at > ? AND action LIKE 'review_capture.%') < ?`,
    )
    .bind(crypto.randomUUID(), reviewer.id, action, target.type, target.id, metadata, now.toISOString(), auditOriginJson(), ...repeat.params, reviewer.id, since(3_600_000), CAPTURES_PER_HOUR)
    .run();
  if ((res.meta as { changes?: number } | undefined)?.changes) return { recorded: true };
  if (await db.prepare(repeat.sql).bind(...repeat.params).first()) return { recorded: true };
  throw new ReviewError(429, 'rate_limited', 'Too many capture events; try again later');
}
