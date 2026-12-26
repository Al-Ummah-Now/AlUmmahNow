/** Writes moderation_signals and the moderation_actions audit log. */
import type { AiFound, D1Database, ModerationDecision, ModerationScanPayload, ModerationSkipReason, ModerationSubjectType } from '@al-ummah/shared-types';
import { MODERATION_SURFACE_SUBJECT, OUTDATED_FLAG_SQL } from '@al-ummah/shared-types';

export const TRANSLATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface SignalInput {
  payload: ModerationScanPayload;
  language: string | null;
  /** ./answers.ts textHash: what makes the same text of the same item recognisable, without the text */
  textHash: string;
  /** The earlier check whose answer let this one pass */
  answeredBy?: string | undefined;
  scores: Record<string, number>;
  topCategory: string | null;
  topScore: number | null;
  models: string[];
  promptVersion: string;
  decision: ModerationDecision;
  skipReason?: ModerationSkipReason | undefined;
  priority: number;
  translation?: string | undefined;
  rationale?: string | undefined;
  note?: string | undefined;
  /** What stands after the second look; none when there was no such look */
  found?: AiFound[] | undefined;
  /** The text it was made on, kept with a flag only */
  checkedText?: string | undefined;
}

const REVIEWABLE: ModerationDecision[] = ['would_flag', 'would_hide', 'flag', 'hide'];

export async function writeSignal(db: D1Database, input: SignalInput, now: number = Date.now()): Promise<string> {
  const id = crypto.randomUUID();
  const createdAt = new Date(now).toISOString();
  const reviewable = REVIEWABLE.includes(input.decision);
  // An AI failure is not a "safe" verdict: those items go to human review (fail safe).
  const needsReview = reviewable || input.skipReason === 'error';
  // Keep the reviewer translation only for items a reviewer will look at (no content copies otherwise).
  const translation = reviewable && input.translation ? input.translation : null;
  const { payload } = input;

  const statements = [
    db
      .prepare(
        `INSERT INTO moderation_signals (id, subject_type, subject_id, parent_id, surface, author_id, channel_id, language,
           categories_json, top_category, top_score, models, prompt_version, decision, skip_reason, priority,
           review_status, translation, translation_expires_at, text_hash, answered_by_signal, text_at, created_at, found_json, checked_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        MODERATION_SURFACE_SUBJECT[payload.surface],
        payload.subjectId,
        payload.parentId ?? null,
        payload.surface,
        payload.authorId ?? null,
        payload.channelId ?? null,
        input.language,
        JSON.stringify(input.scores),
        input.topCategory,
        input.topScore,
        input.models.join(',') || null,
        input.promptVersion,
        input.decision,
        input.skipReason ?? null,
        input.priority,
        needsReview ? 'pending' : 'n/a',
        translation,
        reviewable ? new Date(now + TRANSLATION_TTL_MS).toISOString() : null,
        input.textHash,
        input.answeredBy ?? null,
        payload.timestamp || null,
        createdAt,
        input.found ? JSON.stringify(input.found) : null,
        reviewable ? (input.checkedText ?? null) : null
      ),
  ];

  if (reviewable) {
    statements.push(
      db
        .prepare(
          `INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, model,
             prompt_version, category, score, reason, details_json, created_at)
           VALUES (?, ?, ?, ?, ?, 'ai', NULL, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          id,
          MODERATION_SURFACE_SUBJECT[payload.surface],
          payload.subjectId,
          input.decision,
          input.models.join(','),
          input.promptVersion,
          input.topCategory,
          input.topScore,
          input.rationale ?? null,
          JSON.stringify({ surface: payload.surface, event: payload.event, note: input.note ?? null, scores: input.scores }),
          createdAt
        )
    );
  }

  // The text was edited: nobody has to decide on flags about what it said before. Never one about a child
  if (payload.timestamp && input.decision !== 'skipped') {
    statements.push(
      db
        .prepare(`UPDATE moderation_signals SET review_status = 'n/a' WHERE subject_type = ? AND subject_id = ? AND id <> ? AND text_at < ? AND ${OUTDATED_FLAG_SQL}`)
        .bind(MODERATION_SURFACE_SUBJECT[payload.surface], payload.subjectId, id, payload.timestamp)
    );
  }

  await db.batch(statements);
  return id;
}

/** Signals (and their AI audit rows) are kept 12 months for appeals and audits (spec §11). */
export const SIGNAL_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * GDPR erasure (story 1.3): tombstone the author on the user's signals and drop their reviewer
 * translations and text hashes (the content-derived fields). Appeals filed by the user are tombstoned too.
 */
export async function eraseUserModerationData(db: D1Database, userId: string, tombstone: string): Promise<void> {
  await db.batch([
    // The AI rationale and scores in the audit rows can paraphrase the user's text
    db
      .prepare('UPDATE moderation_actions SET reason = NULL, details_json = NULL WHERE signal_id IN (SELECT id FROM moderation_signals WHERE author_id = ?)')
      .bind(userId),
    db
      .prepare('UPDATE moderation_signals SET author_id = ?, translation = NULL, translation_expires_at = NULL, text_hash = NULL, found_json = NULL, checked_text = NULL WHERE author_id = ?')
      .bind(tombstone, userId),
    db.prepare('UPDATE moderation_appeals SET user_id = ?, message = NULL WHERE user_id = ?').bind(tombstone, userId),
  ]);
}

/**
 * The item is gone for good: its words are no example any more, and what nobody has decided on is not kept either.
 * A flag about a child keeps its text.
 */
export async function forgetModerationTexts(db: D1Database, subjectType: ModerationSubjectType, subjectId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE moderation_signals SET found_json = NULL, checked_text = CASE WHEN handled_at IS NULL THEN NULL ELSE checked_text END, translation = CASE WHEN handled_at IS NULL THEN NULL ELSE translation END
       WHERE subject_type = ? AND subject_id = ? AND COALESCE(json_extract(categories_json, '$.S4'), 0) = 0`
    )
    .bind(subjectType, subjectId)
    .run();
}

/**
 * Daily: clear the texts of flags and their translations 30 days after the check, except where somebody still has to
 * read them; delete signals and AI audit rows past 12 months. The words of answered ones are examples: admin-api
 * deletes those, by the setting (lib/review/queue.ts purgeAnsweredExamples).
 */
export async function purgeExpiredModerationData(db: D1Database, now: number = Date.now()): Promise<void> {
  const nowIso = new Date(now).toISOString();
  const cutoff = new Date(now - SIGNAL_RETENTION_MS).toISOString();
  await db.batch([
    db
      .prepare('UPDATE moderation_signals SET translation = NULL, checked_text = NULL, translation_expires_at = NULL WHERE translation_expires_at IS NOT NULL AND translation_expires_at < ? AND review_status <> \'pending\'')
      .bind(nowIso),
    // Only an answer makes an example; what nobody answered goes with the texts
    db
      .prepare(
        "UPDATE moderation_signals SET found_json = NULL WHERE found_json IS NOT NULL AND review_status = 'n/a' AND created_at < ?"
      )
      .bind(new Date(now - TRANSLATION_TTL_MS).toISOString()),
    db.prepare("DELETE FROM moderation_actions WHERE actor_type = 'ai' AND created_at < ?").bind(cutoff),
    db.prepare('DELETE FROM moderation_signals WHERE created_at < ?').bind(cutoff),
  ]);
}
