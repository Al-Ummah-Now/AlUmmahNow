/**
 * Answers about AI moderation's flags that are given for several at once, that belong to a video review's finding as
 * well (one flag for a title, wherever it is shown: finding.signal_id), and flags nobody has to answer any more
 * because the text was edited (docs/specs/AI-MODERATION.md §6).
 */
import { aiCategoryOf, CHILD_SAFETY_CATEGORIES, OUTDATED_FLAG_SQL, reviewCategoryOf, type D1Database, type ReviewFlagAnswer } from '@al-ummah/shared-types';
import { maySeeSignal, parseScores, reviewSignal, takesAnswer, type AiVerdict, type Reviewer } from '../aiModeration';
import { noCaseAboutSignalSql } from '../csam';
import { hiddenSignalSql } from '../queue/ai-queue';
import { mirrorToFindings } from '../review/answers';

export type AiSkipReason = 'child_safety' | 'changes_item' | 'not_flagged' | 'not_found';
export interface AiAnswersResult {
  signals: Array<{ id: string; verdict: AiVerdict | null }>;
  skipped: Array<{ id: string; reason: AiSkipReason }>;
}
type Staff = Exclude<Reviewer, string> & { roles: readonly string[] };
export const reviewAnswerOf = (verdict: AiVerdict | null): ReviewFlagAnswer | null => (verdict === null ? null : verdict === 'agree' ? 'right' : 'wrong');

/** Answers one flag, on the review's side too. Null when there is no such check to answer. */
export async function answerSignal(db: D1Database, id: string, verdict: AiVerdict | null, staff: Staff, opts: { note?: string | undefined; bulk?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const result = await reviewSignal(db as never, id, verdict, staff, opts.note, now, !!opts.bulk);
  if (result?.category) await mirrorToFindings(db, staff, { signalId: id, category: reviewCategoryOf(result.category), answer: reviewAnswerOf(verdict), bulk: !!opts.bulk }, now);
  return result;
}

/**
 * One answer for several flags. It only records: a flag whose item would be shown again by "wrong" is left for the row
 * itself, and nothing about a child is answered in passing. A flag that has an answer keeps it and is in neither list.
 * `null` takes back answers that were given this way.
 */
export async function answerSignals(db: D1Database, ids: string[], verdict: AiVerdict | null, staff: Staff, superAdmin: boolean, now = new Date()): Promise<AiAnswersResult> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.decision, s.categories_json, s.review_status, s.review_bulk, s.handled_action, ${hiddenSignalSql} AS hidden
       FROM moderation_signals s WHERE s.id IN (SELECT value FROM json_each(?))${superAdmin ? '' : ` AND ${noCaseAboutSignalSql('s')}`}`,
    )
    .bind(JSON.stringify(ids))
    .all<{ id: string; decision: string; categories_json: string; review_status: string; review_bulk: number; handled_action: string | null; hidden: number }>();
  const rows = new Map((results ?? []).map((r) => [r.id, r]));
  const out: AiAnswersResult = { signals: [], skipped: [] };
  for (const id of ids) {
    const row = rows.get(id);
    const answered = row?.review_status === 'agreed' || row?.review_status === 'disagreed';
    let reason: AiSkipReason | null = null;
    if (!row) reason = 'not_found';
    else if (verdict === null ? !(answered && row.review_bulk) : answered) continue;
    else if (verdict !== null) {
      const scores = parseScores(row.categories_json);
      if (CHILD_SAFETY_CATEGORIES.some((c) => (scores[c] ?? 0) > 0)) reason = 'child_safety';
      else if (row.decision === 'skipped' || !takesAnswer(row.decision, verdict)) reason = 'not_flagged';
      else if (verdict === 'disagree' && row.hidden) reason = 'changes_item';
    }
    if (reason) out.skipped.push({ id, reason });
    else if (await answerSignal(db, id, verdict, staff, { bulk: verdict !== null, now })) out.signals.push({ id, verdict });
  }
  return out;
}

/** A finding of a review that came from AI moderation was answered: the flag there has the same answer. */
export async function mirrorToSignals(db: D1Database, findings: Array<{ signal_id: string | null; category: string }>, answer: ReviewFlagAnswer | null, staff: Staff, superAdmin: boolean, opts: { bulk: boolean; now: Date }): Promise<void> {
  for (const f of findings) {
    if (!f.signal_id || !(await maySeeSignal(db as never, f.signal_id, superAdmin))) continue;
    const row = await db.prepare('SELECT top_category, review_status FROM moderation_signals WHERE id = ?').bind(f.signal_id).first<{ top_category: string | null; review_status: string }>();
    // A check has one answer, about what it flagged first of all
    if (!row?.top_category || row.top_category !== aiCategoryOf(f.category)) continue;
    if (opts.bulk && answer !== null && row.review_status !== 'pending') continue;
    await reviewSignal(db as never, f.signal_id, answer === null ? null : answer === 'right' ? 'agree' : 'disagree', staff, undefined, opts.now, opts.bulk);
  }
}

/** Flags one run of the job closes at most */
export const OUTDATED_MAX = 500;
const LATER_CHECK_SQL = `EXISTS (SELECT 1 FROM moderation_signals n WHERE n.subject_type = s.subject_type AND n.subject_id = s.subject_id AND n.id <> s.id AND n.decision <> 'skipped'
  AND COALESCE(n.text_at, n.created_at) > COALESCE(s.text_at, s.created_at))`;

/**
 * Flags from before an edit whose newer text has been checked since. New ones are closed by the check itself
 * (processor moderation/store.ts); this is for those stored earlier. `apply` false only counts.
 */
export async function closeOutdated(db: D1Database, apply: boolean, actorId: string, now = new Date()): Promise<{ found: number; closed: number; more: boolean }> {
  const { results } = await db.prepare(`SELECT s.id FROM moderation_signals s WHERE ${OUTDATED_FLAG_SQL} AND ${LATER_CHECK_SQL} ORDER BY s.created_at LIMIT ?`).bind(OUTDATED_MAX + 1).all<{ id: string }>();
  const ids = (results ?? []).map((r) => r.id);
  const more = ids.length > OUTDATED_MAX;
  const batch = ids.slice(0, OUTDATED_MAX);
  if (!apply || !batch.length) return { found: batch.length, closed: 0, more };
  await db.batch([
    db.prepare(`UPDATE moderation_signals SET review_status = 'n/a' WHERE id IN (SELECT value FROM json_each(?)) AND ${OUTDATED_FLAG_SQL}`).bind(JSON.stringify(batch)),
    db
      .prepare("INSERT INTO moderation_actions (id, signal_id, subject_type, subject_id, action, actor_type, actor_id, reason, details_json, created_at) VALUES (?, NULL, 'ai_moderation', 'outdated', 'close_outdated', 'user', ?, NULL, ?, ?)")
      .bind(crypto.randomUUID(), actorId, JSON.stringify({ closed: batch.length, ids: batch }), now.toISOString()),
  ]);
  return { found: batch.length, closed: batch.length, more };
}
