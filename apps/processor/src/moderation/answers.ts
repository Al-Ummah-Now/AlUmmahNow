/**
 * The same thing is not asked twice (docs/specs/AI-MODERATION.md §6): when a person said that the AI was wrong
 * about a text, the identical text of the same item is not flagged again for that category.
 *
 * Only a hash is kept. It covers the kind of item and its id as well as the text, so the same sentence
 * written on two items has two hashes and nobody can be matched by what they wrote.
 */
import type { D1Database, ModerationScanPayload } from '@al-ummah/shared-types';
import { CHILD_SAFETY_CATEGORIES, isChildSafetyCategory, isSevereReviewCategory, MODERATION_SURFACE_SUBJECT } from '@al-ummah/shared-types';
import { PROMPT_VERSION } from './config';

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
  review_bulk: number;
  prompt_version: string | null;
}

const CHILD_SAFETY_SCORED = CHILD_SAFETY_CATEGORIES.map((c) => `COALESCE(json_extract(s.categories_json, '$.${c}'), 0) > 0`).join(' OR ');

/** What people did to the item itself, in the action log of the AI's page and in the site's audit log (Reports, Content). */
const REMOVED = ['hide', 'delete', 'unpublish'];
/** Two holds that end apart: restoring a deleted video leaves it unpublished. */
const HELD = "'hide', 'delete', 'restore'";
const PUBLISHED = "'unpublish', 'republish'";
/** The audit log's key of an item; it calls a comment on a post a comment too. */
const auditKey = (type: string, id: string) => `content:${type === 'post_comment' ? 'comment' : type}:${id}`;

/**
 * Whether the text has to be asked about whatever was answered: a check of it ever scored for child safety (also one
 * nobody has answered); a person hid, deleted or unpublished the item and it was not shown again; a reviewer's last
 * decision on it was to reject it; or it has a report that was not dismissed, or any about child safety. What was done
 * is read from the logs: a later answer overwrites handled_action, never a log.
 * An item under a case never gets here: the database takes the hash off its answers (admin-api migration 0072), so
 * nothing about a case is read in this worker.
 */
async function alwaysAsked(db: D1Database, payload: ModerationScanPayload, hash: string): Promise<boolean> {
  const type = MODERATION_SURFACE_SUBJECT[payload.surface];
  const id = payload.subjectId;
  const row = await db
    .prepare(
      `WITH v AS (
         SELECT a.action AS action, a.created_at AS at, a.rowid AS n FROM moderation_actions a
           WHERE a.subject_type = ? AND a.subject_id = ? AND a.actor_type = 'user' AND a.action IN (${HELD}, ${PUBLISHED})
         UNION ALL
         SELECT json_extract(l.new_value, '$.action'), l.created_at, l.rowid FROM site_settings_log l
           WHERE l.key = ? AND json_extract(l.new_value, '$.action') IN (${HELD}, ${PUBLISHED})
       )
       SELECT EXISTS (SELECT 1 FROM moderation_signals s WHERE s.subject_type = ? AND s.subject_id = ? AND s.text_hash = ? AND (${CHILD_SAFETY_SCORED})) AS child,
              (SELECT v.action FROM v WHERE v.action IN (${HELD}) ORDER BY v.at DESC, v.n DESC LIMIT 1) AS held,
              (SELECT v.action FROM v WHERE v.action IN (${PUBLISHED}) ORDER BY v.at DESC, v.n DESC LIMIT 1) AS published,
              (SELECT c.status FROM content_reviews c WHERE c.subject_type = ? AND c.subject_id IN (?, ?) AND c.decided_at IS NOT NULL
                ORDER BY c.decided_at DESC LIMIT 1) AS review,
              EXISTS (SELECT 1 FROM reports r WHERE r.entity_id = ? AND (r.status <> 'dismissed' OR r.reason = 'child_safety')) AS reported`
    )
    // A review names a post as <channel>/<post>
    .bind(type, id, auditKey(type, id), type, id, hash, type, id, `${payload.channelId ?? ''}/${id}`, id)
    .first<{ child: number; held: string | null; published: string | null; review: string | null; reported: number }>();
  return !row || !!row.child || [row.held, row.published].some((action) => REMOVED.includes(action ?? '')) || row.review === 'rejected' || !!row.reported;
}

/**
 * Categories a person has already called wrong for this very text, each with the check they answered. The latest
 * answer counts. "The AI is right" speaks for its category only; saying that the AI missed something is about the
 * whole text, so it ends every older "wrong". Which answer is the latest goes by when it was given (reviewed_at):
 * hiding or restoring the item changes handled_at. Only a check that flagged the text can have been wrong about it.
 */
export async function answeredCategories(db: D1Database, payload: ModerationScanPayload, hash: string): Promise<Map<string, string>> {
  const { results } = await db
    .prepare(
      `SELECT id, top_category, review_status, missed_category, review_bulk, prompt_version FROM moderation_signals
       WHERE subject_type = ? AND subject_id = ? AND text_hash = ? AND ((review_status IN ('agreed', 'disagreed') AND decision NOT IN ('none', 'skipped')) OR missed_category IS NOT NULL)
       ORDER BY COALESCE(reviewed_at, handled_at) DESC, rowid DESC LIMIT 50`
    )
    .bind(MODERATION_SURFACE_SUBJECT[payload.surface], payload.subjectId, hash)
    .all<AnswerRow>();

  const latest = new Map<string, string | null>();
  for (const row of results ?? []) {
    if (row.missed_category) break;
    const category = row.top_category;
    if (!category || isChildSafetyCategory(category) || latest.has(category)) continue;
    // What must not get through is asked again when the rules have changed, or when it was answered with several others
    const counts = !isSevereReviewCategory(category) || (!row.review_bulk && row.prompt_version === PROMPT_VERSION);
    latest.set(category, row.review_status === 'disagreed' && counts ? row.id : null);
  }
  const answered = new Map([...latest].filter((entry): entry is [string, string] => entry[1] !== null));
  return answered.size && !(await alwaysAsked(db, payload, hash)) ? answered : new Map();
}
