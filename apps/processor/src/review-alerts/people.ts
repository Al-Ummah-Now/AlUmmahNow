/**
 * Who the Admin app may alert about a review, read again before every send (reports D1): the review is one that may be
 * told, the person turned the alert on, still holds a role that reviews, and has not had this alert in the last hour.
 */
import { isReviewer, noCaseAboutReviewSql, reviewAlertRecipients, type D1Database, type ReviewAlertSettings, type ReviewPushKind } from '@al-ummah/shared-types';

const HOUR_MS = 3_600_000;

const STATUSES = { waiting: "'in_review', 'appealed'", decided: "'approved', 'rejected'" } as const;

/**
 * The review if it is still `state` and may be told. Child safety never is: an item under a case, or one that was ever
 * escalated (a minor, extremism). `appealFrom`: who rejected it before; an appeal is not theirs to decide.
 */
export async function tellableReview(db: D1Database, reviewId: string, state: keyof typeof STATUSES): Promise<{ appealFrom: string | null } | null> {
  return db
    .prepare(
      `SELECT (SELECT a.decided_by FROM content_reviews a WHERE a.id = r.appeal_of) AS appealFrom FROM content_reviews r
       WHERE r.id = ? AND r.status IN (${STATUSES[state]})
         AND NOT EXISTS (SELECT 1 FROM content_reviews e WHERE e.subject_type = r.subject_type AND e.subject_id = r.subject_id AND e.escalate = 1)
         AND ${noCaseAboutReviewSql('r')}`,
    )
    .bind(reviewId)
    .first<{ appealFrom: string | null }>();
}

/** Everyone who turned `kind` on, is still on the staff with a role that reviews, and was not told in the last hour. */
export async function peopleToTell(db: D1Database, kind: ReviewPushKind, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT p.user_id, COALESCE((SELECT s.role FROM admin_staff s WHERE s.user_id = p.user_id AND s.active = 1), (SELECT r.role FROM review_staff r WHERE r.user_id = p.user_id)) AS role
       FROM admin_review_push p WHERE p.kind = ? AND p.enabled = 1 AND p.sent_at <= ? ORDER BY p.user_id`,
    )
    .bind(kind, now - HOUR_MS)
    .all<{ user_id: string; role: string | null }>();
  return (results ?? []).filter((row) => isReviewer(row.role ? [row.role] : [])).map((row) => row.user_id);
}

/**
 * Of `people`, whose turn it is at this step. The rota says when for those on it; someone who turned the alert on and
 * is not on the rota hears at once. Paused, or alerts off: nobody.
 */
export function atStep(people: string[], settings: ReviewAlertSettings, step: 0 | 1 | 2, now: number): string[] {
  if (!settings.enabled) return [];
  const turn = new Set(reviewAlertRecipients(settings, { seniorOnly: false }, step, now));
  const placed = new Set([...settings.owners, ...settings.rota.map((entry) => entry.userId)]);
  return people.filter((userId) => turn.has(userId) || (step === 0 && !placed.has(userId)));
}

/** Takes the person's alert for this hour. False: another message took it first. */
export async function takeHour(db: D1Database, kind: ReviewPushKind, userId: string, now: number): Promise<boolean> {
  const result = await db.prepare('UPDATE admin_review_push SET sent_at = ? WHERE user_id = ? AND kind = ? AND enabled = 1 AND sent_at <= ?').bind(now, userId, kind, now - HOUR_MS).run();
  return Number((result.meta as { changes?: number } | undefined)?.changes) > 0;
}

/** No device took it: the next one may be sent within the hour. */
export async function giveHourBack(db: D1Database, kind: ReviewPushKind, userId: string, now: number): Promise<void> {
  await db.prepare('UPDATE admin_review_push SET sent_at = 0 WHERE user_id = ? AND kind = ? AND sent_at = ?').bind(userId, kind, now).run();
}
