/**
 * The same thing is not asked twice (docs/specs/AI-MODERATION.md §6): when a person said that the AI was wrong
 * about a text, the identical text of the same item is not flagged again for that category.
 *
 * Only a hash is kept. It covers the kind of item and its id as well as the text, so the same sentence
 * written on two items has two hashes and nobody can be matched by what they wrote.
 */
import type { D1Database, ModerationScanPayload } from '@al-ummah/shared-types';
import { CHILD_SAFETY_CATEGORIES, isChildSafetyCategory, MODERATION_SURFACE_SUBJECT } from '@al-ummah/shared-types';

/** SHA-256 (hex) of the item and its normalised text. Changed text has another hash, so it is checked afresh. */
export async function textHash(payload: Pick<ModerationScanPayload, 'surface' | 'subjectId'>, normalised: string): Promise<string> {
  const input = JSON.stringify([MODERATION_SURFACE_SUBJECT[payload.surface], payload.subjectId, normalised]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface AnswerRow {
  id: string;
  top_category: string | null;
  review_status: string;
  missed_category: string | null;
}

const CHILD_SAFETY_SCORED = CHILD_SAFETY_CATEGORIES.map((c) => `COALESCE(json_extract(s.categories_json, '$.${c}'), 0) > 0`).join(' OR ');

/**
 * Whether the text has to be asked about whatever was answered: a check of it ever scored for child safety (also one
 * nobody has answered), a person hid the item and it was not shown again, or it has an open report or any
 * child-safety report. The hide is read from the action log: a later answer
 * overwrites handled_action, never the log.
 * An item under a case never gets here: admin-api takes the hash off its answers (lib/csam.ts, reviewSignal), so
 * nothing about a case is read in this worker.
 */
async function alwaysAsked(db: D1Database, payload: ModerationScanPayload, hash: string): Promise<boolean> {
  const type = MODERATION_SURFACE_SUBJECT[payload.surface];
  const row = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM moderation_signals s WHERE s.subject_type = ? AND s.subject_id = ? AND s.text_hash = ? AND (${CHILD_SAFETY_SCORED})) AS child,
              (SELECT a.action FROM moderation_actions a WHERE a.subject_type = ? AND a.subject_id = ? AND a.actor_type = 'user' AND a.action IN ('hide', 'restore')
                ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1) AS visibility,
              EXISTS (SELECT 1 FROM reports r WHERE r.entity_id = ? AND (r.status IN ('pending', 'reviewing') OR r.reason = 'child_safety')) AS reported`
    )
    .bind(type, payload.subjectId, hash, type, payload.subjectId, payload.subjectId)
    .first<{ child: number; visibility: string | null; reported: number }>();
  return !row || !!row.child || row.visibility === 'hide' || !!row.reported;
}

/**
 * Categories a person has already called wrong for this very text, each with the check they answered. The latest
 * answer counts. "The AI is right" speaks for its category only; saying that the AI missed something is about the
 * whole text, so it ends every older "wrong".
 */
export async function answeredCategories(db: D1Database, payload: ModerationScanPayload, hash: string): Promise<Map<string, string>> {
  const { results } = await db
    .prepare(
      `SELECT id, top_category, review_status, missed_category FROM moderation_signals
       WHERE subject_type = ? AND subject_id = ? AND text_hash = ? AND (review_status IN ('agreed', 'disagreed') OR missed_category IS NOT NULL)
       ORDER BY COALESCE(handled_at, reviewed_at) DESC, rowid DESC LIMIT 50`
    )
    .bind(MODERATION_SURFACE_SUBJECT[payload.surface], payload.subjectId, hash)
    .all<AnswerRow>();

  const latest = new Map<string, string | null>();
  for (const row of results ?? []) {
    if (row.missed_category) break;
    const category = row.top_category;
    if (!category || isChildSafetyCategory(category) || latest.has(category)) continue;
    latest.set(category, row.review_status === 'disagreed' ? row.id : null);
  }
  const answered = new Map([...latest].filter((entry): entry is [string, string] => entry[1] !== null));
  return answered.size && !(await alwaysAsked(db, payload, hash)) ? answered : new Map();
}
