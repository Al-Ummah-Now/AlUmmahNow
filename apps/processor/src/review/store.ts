/**
 * Review rows in reports D1 (admin-api migrations 0024, 0025; docs/specs/VIDEO-REVIEW.md §4).
 * Plain functions over D1 so they are unit tested with node:sqlite.
 */
import { escalatedReviewSql, nsfwReviewSql, REVIEW_PROMPT_VERSION, reviewSubjectId, type D1Database, type ReviewFinding, type ReviewRouting, type VideoReviewAppealPayload, type VideoReviewScanPayload, type VideoReviewSettings } from '@al-ummah/shared-types';

export { REVIEW_PROMPT_VERSION };

/** Only flagged findings are stored: what a reviewer looks at. */
export const STORE_SCORE = 0.1;

export interface ReviewRow {
  id: string;
  status: string;
  route: string | null;
  checked_at: string | null;
  risk: number | null;
  nsfw: number;
  escalate: number;
  hold_cause: string | null;
  /** A person's decision */
  decided_at: string | null;
}

export async function getReviewRow(db: D1Database, id: string): Promise<ReviewRow | null> {
  return db.prepare('SELECT id, status, route, checked_at, risk, nsfw, escalate, hold_cause, decided_at FROM content_reviews WHERE id = ?').bind(id).first<ReviewRow>();
}

/** The row exists from the moment the check starts (the queue shows "checking" items that stall). */
export async function startReviewRow(db: D1Database, p: VideoReviewScanPayload, now: string, subjectType = 'video'): Promise<void> {
  await db
    .prepare(
      `INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, trigger, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(p.reviewId, subjectType, reviewSubjectId(p), p.channelId ?? null, p.ownerId ?? null, p.mode === 'shadow' ? 'shadow' : 'checking', p.mode, p.timing, p.trigger, now, now)
    .run();
}

export interface FinishInput {
  routing: ReviewRouting;
  findings: ReviewFinding[];
  partial: boolean;
  models: string[];
  costUsd: number;
  mediaRetentionDays: number;
  /** The limits it was routed by, and how many pictures were looked at or had nothing on them */
  thresholds?: VideoReviewSettings['thresholds'] | undefined;
  frames?: { checked: number; skipped: number } | undefined;
}

/** One in this many videos that pass is also shown to a person, to learn what the check misses */
export const SAMPLE_EVERY = 2;
/** Chosen by the review's id, so a check that runs again gives the same answer. */
export function isSampled(reviewId: string): boolean {
  let n = 0;
  for (const ch of reviewId) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n % SAMPLE_EVERY === 0;
}

/** The row's status after the automated check (the video's own state is api-videos'). */
export function rowStatusAfter(p: VideoReviewScanPayload, routing: ReviewRouting): string {
  if (p.mode === 'shadow') return 'shadow';
  if (routing.route === 'approve') return p.timing === 'post' ? 'post_review' : 'approved';
  return 'in_review';
}

export async function finishReviewRow(db: D1Database, p: VideoReviewScanPayload, input: FinishInput, now: Date): Promise<void> {
  const iso = now.toISOString();
  const status = rowStatusAfter(p, input.routing);
  const decided = status === 'approved' || status === 'post_review' || status === 'shadow';
  const purge = decided ? new Date(now.getTime() + input.mediaRetentionDays * 86_400_000).toISOString() : null;
  const kept = input.findings.filter((f) => f.score >= STORE_SCORE).sort((a, b) => b.score - a.score).slice(0, 200);
  const statements = [
    db.prepare('DELETE FROM content_review_findings WHERE review_id = ?').bind(p.reviewId),
    ...kept.map((f) =>
      db
        .prepare(
          `INSERT INTO content_review_findings (id, review_id, source, category, score, at_ms, end_ms, media_key, text, quran_ref, model, rationale, created_at, quote, time_approx, content_hash, decisive, first_score, field, signal_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(crypto.randomUUID(), p.reviewId, f.source, f.category, f.score, f.atMs ?? null, f.endMs ?? null, f.mediaKey ?? null, f.text ?? null, f.quranRef ?? null, f.model, f.rationale ?? null, iso, f.quote ?? null, f.timeApprox ? 1 : 0, f.contentHash ?? null, input.routing.decisive.includes(f) ? 1 : 0, f.firstScore ?? null, f.field ?? null, f.signalId ?? null),
    ),
    db
      .prepare(
        `UPDATE content_reviews SET status = ?, route = ?, risk = ?, nsfw = ?, escalate = ?, hold_cause = ?, top_category = ?, findings_count = ?,
           partial = ?, models = ?, prompt_version = ?, cost_usd = ?, checked_at = ?, sla_due_at = ?, media_purge_after = ?, updated_at = ?,
           thresholds = ?, frames_checked = ?, frames_skipped = ?, sample = ?
         WHERE id = ?`,
      )
      .bind(
        status,
        input.routing.route,
        input.routing.risk,
        input.routing.nsfw ? 1 : 0,
        input.routing.escalate ? 1 : 0,
        input.routing.holdCause ?? null,
        input.routing.reasons[0]?.category ?? null,
        kept.length,
        input.partial ? 1 : 0,
        input.models.join(','),
        REVIEW_PROMPT_VERSION,
        input.costUsd,
        iso,
        status === 'in_review' ? iso : null,
        purge,
        iso,
        input.thresholds ? JSON.stringify(input.thresholds) : null,
        input.frames?.checked ?? null,
        input.frames?.skipped ?? null,
        input.routing.route === 'approve' && input.frames && isSampled(p.reviewId) ? 1 : 0,
        p.reviewId,
      ),
  ];
  await db.batch(statements);
}

/** An image result that was taken, or that nothing waits for any more: the hourly resend (resend.ts) leaves it alone. */
export async function settleImageResult(db: D1Database, id: string, now: Date): Promise<void> {
  await db.prepare('UPDATE content_reviews SET result_settled_at = ? WHERE id = ? AND result_settled_at IS NULL').bind(now.toISOString(), id).run();
}

export async function imageResultSettled(db: D1Database, id: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS settled FROM content_reviews WHERE id = ? AND result_settled_at IS NOT NULL').bind(id).first());
}

/** A held result nobody has to decide: kept as a record, out of the queue. */
export async function recordOnly(db: D1Database, id: string, now: Date): Promise<void> {
  await db.prepare("UPDATE content_reviews SET status = 'shadow', sla_due_at = NULL, updated_at = ? WHERE id = ? AND status = 'in_review' AND decided_at IS NULL").bind(now.toISOString(), id).run();
}

/** The creator's appeal: a new row pointing at the rejected one (VR10) and handled as it was. Says whether it is for seniors. */
export async function openAppealRow(db: D1Database, a: VideoReviewAppealPayload): Promise<{ escalated: boolean }> {
  await db
    .prepare(
      `INSERT INTO content_reviews (id, subject_type, subject_id, channel_id, owner_id, status, mode, timing, trigger, hold_cause, escalate, nsfw, appeal_of, appeal_message, sla_due_at, created_at, updated_at)
       SELECT ?, 'video', ?, ?, ?, 'appealed', r.mode, r.timing, 'appeal', 'appeal', ${escalatedReviewSql('r')}, ${nsfwReviewSql('r')}, ?, ?, ?, ?, ?
       FROM content_reviews r WHERE r.id = ?
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(a.appealReviewId, a.videoId, a.channelId ?? null, a.ownerId ?? null, a.reviewId, a.message, a.at, a.at, a.at, a.reviewId)
    .run();
  return { escalated: !!(await getReviewRow(db, a.appealReviewId))?.escalate };
}

/** Who gets the instant alert; escalations go to seniors only (VR7). */
export async function alertRecipients(db: D1Database, escalated: boolean): Promise<string[]> {
  const rows = await db
    .prepare(escalated ? 'SELECT user_id FROM review_alert_subscribers WHERE senior = 1' : 'SELECT user_id FROM review_alert_subscribers')
    .all<{ user_id: string }>();
  return (rows.results ?? []).map((r) => r.user_id);
}
