/**
 * What people answer about the findings of a review (docs/specs/VIDEO-REVIEW.md §12): right or wrong for each one, what
 * the check missed, and that nothing was missed in a video that passed. An answer changes neither the video nor the
 * review's state, so it can be given in every state, also where the check only records.
 *
 * Answers are kept by what the finding is about (shared-types reviewFlagKey), so they are still there after the check
 * has run again. One that only fits by its time is shown as an earlier answer and counts for nothing.
 */
import {
  isReviewMissedCategory,
  reviewFlagKey,
  reviewLineSql,
  sameReviewMoment,
  type D1Database,
  type ReviewAnswerCounts,
  type ReviewAnswerView,
  type ReviewFlagAnswer,
  type ReviewMissedCategory,
  type ReviewMissedView,
} from '@al-ummah/shared-types';
import { ReviewError, audit, openReview, shownTo, type ReviewEnv, type ReviewFindingRow, type ReviewRow, type Reviewer } from './queue';

/** Findings of one review a request may name, and that a review shows */
export const FINDINGS_MAX = 200;
export const REASON_MAX = 500;
/** What people may add to one review as missed */
export const MISSED_MAX = 50;

type PersonName = { name: string | null; en: string | null; ar: string | null };

export interface AnswerRow {
  id: string;
  review_id: string;
  finding_id: string | null;
  source: string | null;
  category: string;
  flag_key: string;
  at_ms: number | null;
  end_ms: number | null;
  answer: ReviewFlagAnswer | 'missed' | 'clean';
  reason: string | null;
  answered_by: string;
  updated_at: string;
}

type Names = (id: string | null) => { decided_by_name: string | null; decided_by_name_en: string | null; decided_by_name_ar: string | null };

const isFlagAnswer = (row: AnswerRow): row is AnswerRow & { answer: ReviewFlagAnswer } => row.answer === 'right' || row.answer === 'wrong';

/** The findings of a review; an appeal shows those of the review it is about. */
export async function readFindings(db: D1Database, reviewId: string): Promise<ReviewFindingRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, review_id, source, category, score, first_score, at_ms, end_ms, time_approx, media_key, content_hash, quote, text, quran_ref, model, rationale, decisive
       FROM content_review_findings WHERE review_id IN ${reviewLineSql('?')} ORDER BY score DESC, id LIMIT ${FINDINGS_MAX}`,
    )
    .bind(reviewId)
    .all<ReviewFindingRow>();
  // Before the words had their own time, a passage had only the time it starts at
  return (results ?? []).map((f) => ({ ...f, time_approx: f.time_approx ?? (f.source === 'transcript' && f.at_ms !== null ? 1 : 0) }));
}

/** Every answer about the subject of this review, the latest first. */
export async function readAnswers(db: D1Database, row: Pick<ReviewRow, 'subject_type' | 'subject_id'>): Promise<AnswerRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, review_id, finding_id, source, category, flag_key, at_ms, end_ms, answer, reason, answered_by, updated_at
       FROM content_review_answers WHERE subject_type = ? AND subject_id = ? ORDER BY updated_at DESC, id LIMIT 1000`,
    )
    .bind(row.subject_type, row.subject_id)
    .all<AnswerRow>();
  return results ?? [];
}

const personOf = (row: AnswerRow, viewer: Reviewer, names: Names) => {
  const n = names(row.answered_by);
  return { answered_at: row.updated_at, answered_by_me: row.answered_by === viewer.id, answered_by_name: n.decided_by_name, answered_by_name_en: n.decided_by_name_en, answered_by_name_ar: n.decided_by_name_ar };
};
const answerView = (row: AnswerRow & { answer: ReviewFlagAnswer }, viewer: Reviewer, names: Names): ReviewAnswerView => ({ answer: row.answer, reason: row.reason, ...personOf(row, viewer, names) });
const missedView = (row: AnswerRow, viewer: Reviewer, names: Names): ReviewMissedView => ({ id: row.id, category: row.category as ReviewMissedCategory, at_ms: row.at_ms, note: row.reason, ...personOf(row, viewer, names) });

interface Matched {
  finding: ReviewFindingRow;
  key: string;
  exact: (AnswerRow & { answer: ReviewFlagAnswer }) | null;
}

/** Each finding with its key and its own answer. The id fits as well: the words an older key was made of are deleted in time. */
async function match(findings: ReviewFindingRow[], answers: AnswerRow[]): Promise<Matched[]> {
  const flags = answers.filter(isFlagAnswer);
  return Promise.all(
    findings.map(async (finding) => {
      const key = await reviewFlagKey(finding);
      return { finding, key, exact: flags.find((a) => a.category === finding.category && (a.finding_id === finding.id || a.flag_key === key)) ?? null };
    }),
  );
}

const countOf = (matched: Matched[]): ReviewAnswerCounts => {
  const right = matched.filter((m) => m.exact?.answer === 'right').length;
  const wrong = matched.filter((m) => m.exact?.answer === 'wrong').length;
  return { right, wrong, open: matched.length - right - wrong };
};

export type ReviewFindingView = Omit<ReviewFindingRow, 'review_id'> & { answer: ReviewAnswerView | null; earlier_answer: ReviewAnswerView | null };

/** The findings with their answers, what was missed, and how many of each there are. */
export async function answersOf(reviewer: Reviewer, findings: ReviewFindingRow[], answers: AnswerRow[], names: Names) {
  const matched = await match(findings, answers);
  const own = new Set(matched.flatMap((m) => (m.exact ? [m.exact.id] : [])));
  const others = answers.filter(isFlagAnswer).filter((a) => !own.has(a.id));
  const views = matched.map(({ finding, exact }): ReviewFindingView => {
    const { review_id: _review, ...rest } = finding;
    const earlier = exact ? undefined : others.find((a) => sameReviewMoment({ ...a, source: a.source ?? '' }, finding));
    return { ...rest, answer: exact ? answerView(exact, reviewer, names) : null, earlier_answer: earlier ? answerView(earlier, reviewer, names) : null };
  });
  const clean = answers.find((a) => a.answer === 'clean');
  return {
    findings: views,
    missed: answers.filter((a) => a.answer === 'missed').map((a) => missedView(a, reviewer, names)),
    clean: clean ? personOf(clean, reviewer, names) : null,
    answers: countOf(matched),
  };
}

const cut = (value: string | null | undefined): string | null => value?.trim().slice(0, REASON_MAX) || null;
const changed = (result: unknown): number => ((result as { results?: unknown[] } | undefined)?.results ?? []).length;

/** An answer is written only while the reviewer may open the review: a takedown or an escalation in between stops it. */
const insertSql = (reviewer: Reviewer, conflict: string) =>
  `INSERT INTO content_review_answers (id, review_id, subject_type, subject_id, owner_id, finding_id, source, category, flag_key, score, model, prompt_version, at_ms, end_ms, answer, reason, answered_by, created_at, updated_at)
   SELECT ?, ?, r.subject_type, r.subject_id, r.owner_id, ?, ?, ?, ?, ?, ?, r.prompt_version, ?, ?, ?, ?, ?, ?, ? FROM content_reviews r
   WHERE r.id = ?${shownTo(reviewer).map((c) => ` AND ${c}`).join('')}
   ON CONFLICT(subject_type, subject_id, category, flag_key) ${conflict} RETURNING flag_key, category`;

export interface AnswerInput {
  /** 'all': every finding that has no answer yet */
  findings: string[] | 'all';
  /** null takes the answers back */
  answer: ReviewFlagAnswer | null;
  reason?: string | null;
}

export async function answerFindings(env: ReviewEnv, reviewer: Reviewer, id: string, input: AnswerInput, now = new Date()): Promise<{ findings: Array<{ id: string; answer: ReviewFlagAnswer | null }>; answers: ReviewAnswerCounts }> {
  const db = env.REPORTS_DB;
  const row = await openReview(db, reviewer, id);
  const before = await match(await readFindings(db, id), await readAnswers(db, row));
  const all = input.findings === 'all';
  if (all && input.answer === null) throw new ReviewError(400, 'invalid_request', 'Name the findings whose answers are taken back');
  const asked = all ? before.filter((m) => !m.exact) : before.filter((m) => input.findings.includes(m.finding.id));
  if (!all && asked.length !== new Set(input.findings).size) throw new ReviewError(404, 'not_found', 'Not a finding of this review');
  if (!asked.length) return { findings: [], answers: countOf(before) };

  const iso = now.toISOString();
  const reason = cut(input.reason);
  const { answer } = input;
  const results = await db.batch(
    asked.map(({ finding: f, key, exact }) =>
      answer === null
        ? db
            .prepare(`DELETE FROM content_review_answers WHERE id = ? AND EXISTS (SELECT 1 FROM content_reviews r WHERE r.id = ?${shownTo(reviewer).map((c) => ` AND ${c}`).join('')}) RETURNING flag_key, category`)
            .bind(exact?.id ?? '', id)
        : db
            .prepare(insertSql(reviewer, all ? 'DO NOTHING' : 'DO UPDATE SET review_id = excluded.review_id, finding_id = excluded.finding_id, score = excluded.score, model = excluded.model, prompt_version = excluded.prompt_version, at_ms = excluded.at_ms, end_ms = excluded.end_ms, answer = excluded.answer, reason = excluded.reason, answered_by = excluded.answered_by, updated_at = excluded.updated_at'))
            // An answer kept under an older key is replaced under that key, never written a second time
            .bind(crypto.randomUUID(), f.review_id, f.id, f.source, f.category, exact?.flag_key ?? key, f.score, f.model, f.at_ms, f.end_ms, answer, reason, reviewer.id, iso, iso, id),
    ),
  );
  // Two findings about the same words share one answer: the second write of 'all' does nothing, and both have it
  const after = await match(before.map((m) => m.finding), await readAnswers(db, row));
  const written = after.filter((m) => asked.some((a) => a.finding.id === m.finding.id) && (m.exact?.answer ?? null) === answer);
  if (results.some((r) => changed(r) > 0)) {
    await audit(db, { reviewId: id, subjectId: row.subject_id, action: answer === null ? 'review_answer_removed' : 'review_answer', actorId: reviewer.id, reason, details: { answer, all, findings: written.map((m) => ({ id: m.finding.id, category: m.finding.category })) } }, iso);
  } else {
    // Nothing was written: it may have gone from this reviewer in between
    await openReview(db, reviewer, id);
  }
  return { findings: written.map((m) => ({ id: m.finding.id, answer })), answers: countOf(after) };
}

export interface MissedInput {
  category: string;
  atMs?: number | null;
  note?: string | null;
}

const namesOf = (names: PersonName): Names => () => ({ decided_by_name: names.name, decided_by_name_en: names.en, decided_by_name_ar: names.ar });

const oneMissed = (db: D1Database, row: Pick<ReviewRow, 'subject_type' | 'subject_id'>, missedId: string) =>
  db
    .prepare(`SELECT id, review_id, finding_id, source, category, flag_key, at_ms, end_ms, answer, reason, answered_by, updated_at FROM content_review_answers WHERE id = ? AND subject_type = ? AND subject_id = ? AND answer = 'missed'`)
    .bind(missedId, row.subject_type, row.subject_id)
    .first<AnswerRow>();

/** Adds what the check missed, or changes an entry (`missedId`). */
export async function saveMissed(env: ReviewEnv, reviewer: Reviewer, id: string, input: MissedInput, missedId: string | null, name: PersonName, now = new Date()): Promise<ReviewMissedView> {
  const db = env.REPORTS_DB;
  if (!isReviewMissedCategory(input.category)) throw new ReviewError(400, 'invalid_request', 'Unknown category');
  const row = await openReview(db, reviewer, id);
  const iso = now.toISOString();
  const atMs = input.atMs ?? null;
  const note = cut(input.note);
  let entryId = missedId;
  if (entryId) {
    if (!(await oneMissed(db, row, entryId))) throw new ReviewError(404, 'not_found', 'No such entry');
    await db.prepare('UPDATE content_review_answers SET category = ?, at_ms = ?, reason = ?, answered_by = ?, updated_at = ? WHERE id = ?').bind(input.category, atMs, note, reviewer.id, iso, entryId).run();
  } else {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM content_review_answers WHERE subject_type = ? AND subject_id = ? AND answer = 'missed'").bind(row.subject_type, row.subject_id).first<{ n: number }>();
    if (Number(count?.n ?? 0) >= MISSED_MAX) throw new ReviewError(409, 'too_many', `At most ${MISSED_MAX} entries for one review`);
    entryId = crypto.randomUUID();
    await db.prepare(insertSql(reviewer, 'DO NOTHING')).bind(entryId, id, null, null, input.category, `missed:${entryId}`, null, null, atMs, null, 'missed', note, reviewer.id, iso, iso, id).all();
    // Both cannot be true
    await db.prepare("DELETE FROM content_review_answers WHERE subject_type = ? AND subject_id = ? AND answer = 'clean'").bind(row.subject_type, row.subject_id).run();
  }
  const saved = await oneMissed(db, row, entryId);
  if (!saved) throw new ReviewError(404, 'not_found', 'Review not found');
  await audit(db, { reviewId: id, subjectId: row.subject_id, action: 'review_missed', actorId: reviewer.id, reason: note, details: { entry: entryId, category: input.category, atMs, changed: !!missedId } }, iso);
  return missedView(saved, reviewer, namesOf(name));
}

export async function removeMissed(env: ReviewEnv, reviewer: Reviewer, id: string, missedId: string, now = new Date()): Promise<{ removed: true }> {
  const db = env.REPORTS_DB;
  const row = await openReview(db, reviewer, id);
  const entry = await oneMissed(db, row, missedId);
  if (!entry) throw new ReviewError(404, 'not_found', 'No such entry');
  await db.prepare('DELETE FROM content_review_answers WHERE id = ?').bind(missedId).run();
  await audit(db, { reviewId: id, subjectId: row.subject_id, action: 'review_missed_removed', actorId: reviewer.id, details: { entry: missedId, category: entry.category } }, now.toISOString());
  return { removed: true };
}

/** A person looked at a video that passed and found nothing the check should have seen; `false` takes it back. */
export async function markClean(env: ReviewEnv, reviewer: Reviewer, id: string, clean: boolean, now = new Date()): Promise<{ clean: boolean }> {
  const db = env.REPORTS_DB;
  const row = await openReview(db, reviewer, id);
  const iso = now.toISOString();
  if (clean) {
    if (row.route !== 'approve') throw new ReviewError(409, 'not_passed', 'Only for a video the check let through');
    const missed = await db.prepare("SELECT 1 AS x FROM content_review_answers WHERE subject_type = ? AND subject_id = ? AND answer = 'missed' LIMIT 1").bind(row.subject_type, row.subject_id).first();
    if (missed) throw new ReviewError(409, 'has_missed', 'Something was missed in this one');
    await db.prepare(insertSql(reviewer, 'DO UPDATE SET review_id = excluded.review_id, answered_by = excluded.answered_by, updated_at = excluded.updated_at')).bind(crypto.randomUUID(), id, null, null, 'none', 'clean', null, null, null, null, 'clean', null, reviewer.id, iso, iso, id).all();
  } else {
    await db.prepare("DELETE FROM content_review_answers WHERE subject_type = ? AND subject_id = ? AND answer = 'clean'").bind(row.subject_type, row.subject_id).run();
  }
  await audit(db, { reviewId: id, subjectId: row.subject_id, action: clean ? 'review_clean' : 'review_clean_removed', actorId: reviewer.id }, iso);
  return { clean };
}
