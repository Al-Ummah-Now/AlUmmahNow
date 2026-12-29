/**
 * How often the video review is right, by what people answered, and what follows from it (docs/specs/VIDEO-REVIEW.md
 * §10): limits an admin may accept, and whether there is enough to let it hold videos. Items under a case are left out.
 */
import {
  ANIMATED_PICTURE,
  isSevereReviewCategory,
  noCaseAboutReviewSql,
  REVIEW_PROMPT_VERSION,
  REVIEW_TEST_SET,
  REVIEW_TUNING_MIN,
  reviewFindingHolds,
  reviewFlagKey,
  reviewReadiness,
  suggestReviewLimit,
  type AnsweredFinding,
  type D1Database,
  type ReviewAccuracyCategory,
  type ReviewAccuracyView,
  type ReviewEvidence,
  type VideoReviewSettings,
} from '@al-ummah/shared-types';

const WEEKS = 12;
/** Newest checks the gate looks at, and the flags of those that held */
const CHECKS_MAX = 2000;
const FLAGS_MAX = 5000;
/** Newest answers a suggestion is worked out from */
const ANSWERS_MAX = 5000;
const DAY = 86_400_000;

/** The Monday of a day's week (UTC). */
export function weekOf(iso: string): string {
  const day = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
}

/** The score from which a finding of this category holds a video: its own limit, or what the general ones come to. */
export function limitInForce(category: string, settings: VideoReviewSettings): number {
  for (let hundredths = 1; hundredths <= 100; hundredths++) if (reviewFindingHolds({ category, score: hundredths / 100 }, settings, 'enforce')) return hundredths / 100;
  return 1;
}

interface Row {
  finding_id: string | null;
  flag_key: string;
  category: string;
  answer: 'right' | 'wrong' | 'missed' | 'clean';
  bulk: number;
  score: number | null;
  first_score: number | null;
  subject: string;
  updated_at: string;
}

interface Check {
  id: string;
  subject: string;
  route: string | null;
  hold_cause: string | null;
  decision: string | null;
}
interface Flag {
  id: string;
  review_id: string;
  source: string;
  category: string;
  at_ms: number | null;
  end_ms: number | null;
  text: string | null;
  media_key: string | null;
  content_hash: string | null;
}

const SUBJECT = "subject_type || '/' || subject_id AS subject";
/** Videos and recordings that this version checked, the latest check first */
const CHECKS = `SELECT id, ${SUBJECT}, route, hold_cause, decision FROM (
    SELECT * FROM content_reviews r WHERE checked_at IS NOT NULL AND ${noCaseAboutReviewSql('r')} ORDER BY checked_at DESC LIMIT ${CHECKS_MAX}
  ) WHERE prompt_version = ? AND subject_type IN ('video', 'livestream')`;
const withoutAnswer = (c: Check) => c.route !== 'approve' && (c.hold_cause === 'check_failed' || c.hold_cause === 'budget');

/**
 * Whether a person has said if a held video was held rightly; null: not yet. A decision says it. Otherwise one right flag
 * that holds it is enough, and it was wrong only when every such flag is. "Right" for several at once settles nothing.
 */
async function heldRightly(check: Check, flags: Flag[], answers: Row[]): Promise<boolean | null> {
  if (check.decision === 'reject') return true;
  if (check.decision === 'approve') return false;
  const said = await Promise.all(
    flags.map(async (f) => {
      const key = await reviewFlagKey(f);
      const a = answers.find((x) => x.category === f.category && (x.finding_id === f.id || x.flag_key === key));
      return a?.answer === 'right' && a.bulk ? undefined : a?.answer;
    }),
  );
  if (said.includes('right')) return true;
  return said.length && said.every((x) => x === 'wrong') ? false : null;
}

async function readEvidence(checks: Check[], flags: Flag[], answers: Row[], settings: VideoReviewSettings): Promise<ReviewEvidence> {
  const flagsOf = Map.groupBy(flags, (f) => f.review_id);
  const answersOf = Map.groupBy(answers, (a) => a.subject);
  const evidence: ReviewEvidence = { checked: 0, held: 0, heldAnswered: 0, heldWrong: 0, looked: 0, missed: 0, missedSevere: 0, noAnswer: 0 };
  for (const [subject, all] of Map.groupBy(checks, (c) => c.subject)) {
    const given = answersOf.get(subject) ?? [];
    const latest = all[0]!;
    evidence.checked++;
    if (withoutAnswer(latest)) evidence.noAnswer++;
    const held = await Promise.all(all.filter((c) => c.route !== 'approve' && !withoutAnswer(c)).map((c) => heldRightly(c, flagsOf.get(c.id) ?? [], given)));
    // Checked again after the answer, it passes: it was held wrongly all the same
    if (!held.length && given.some((a) => a.answer === 'wrong' && a.score !== null && reviewFindingHolds({ category: a.category, score: a.score }, settings, 'enforce'))) held.push(false);
    if (held.length) evidence.held++;
    if (held.length && !held.includes(null)) evidence.heldAnswered++;
    if (held.includes(false)) evidence.heldWrong++;
    const missed = given.filter((a) => a.answer === 'missed');
    if (latest.route === 'approve' && given.some((a) => a.answer === 'clean' || a.answer === 'missed')) {
      evidence.looked++;
      if (missed.length) evidence.missed++;
    }
    if (missed.some((a) => isSevereReviewCategory(a.category))) evidence.missedSevere++;
  }
  return evidence;
}

export async function readAccuracy(db: D1Database, settings: VideoReviewSettings, now = new Date(), testSet = REVIEW_TEST_SET): Promise<ReviewAccuracyView> {
  const [answers, checks, flags] = await Promise.all([
    db
      .prepare(
        `SELECT finding_id, flag_key, category, answer, bulk, score, first_score, ${SUBJECT}, updated_at
         FROM content_review_answers WHERE usable = 1 AND prompt_version = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .bind(REVIEW_PROMPT_VERSION, ANSWERS_MAX)
      .all<Row>(),
    db.prepare(CHECKS).bind(REVIEW_PROMPT_VERSION).all<Check>(),
    db
      .prepare(
        `SELECT f.id, f.review_id, f.source, f.category, f.at_ms, f.end_ms, CASE WHEN f.content_hash IS NULL THEN f.text END AS text, f.media_key, f.content_hash FROM (${CHECKS}) c
         JOIN content_review_findings f ON f.review_id = c.id WHERE c.route <> 'approve' AND f.decisive = 1 AND f.category <> '${ANIMATED_PICTURE}' LIMIT ?`,
      )
      .bind(REVIEW_PROMPT_VERSION, FLAGS_MAX)
      .all<Flag>(),
  ]);
  const rows = answers.results ?? [];

  const since = weekOf(new Date(now.getTime() - (WEEKS - 1) * 7 * DAY).toISOString());
  const byCategory = new Map<string, Row[]>();
  for (const row of rows) if (row.answer !== 'clean') byCategory.set(row.category, [...(byCategory.get(row.category) ?? []), row]);
  const categories = [...byCategory].map(([category, all]): ReviewAccuracyCategory => {
    const flags = all.filter((r) => r.answer !== 'missed');
    const weeks = new Map<string, { right: number; wrong: number }>();
    for (const r of flags) {
      const week = weekOf(r.updated_at);
      if (week < since) continue;
      const w = weeks.get(week) ?? { right: 0, wrong: 0 };
      weeks.set(week, w);
      w[r.answer as 'right' | 'wrong']++;
    }
    const answered = flags.flatMap((r): AnsweredFinding[] => (r.score === null ? [] : [{ score: Math.min(r.score, r.first_score ?? r.score), right: r.answer === 'right', bulk: !!r.bulk, subject: r.subject }]));
    return {
      category,
      right: flags.filter((r) => r.answer === 'right').length,
      wrong: flags.filter((r) => r.answer === 'wrong').length,
      bulk: flags.filter((r) => r.bulk).length,
      missed: all.length - flags.length,
      weeks: [...weeks].map(([week, w]) => ({ week, ...w })).sort((a, b) => a.week.localeCompare(b.week)),
      limit: settings.categoryLimits?.[category] ?? null,
      ...suggestReviewLimit(category, answered, limitInForce(category, settings), testSet),
    };
  });
  categories.sort((a, b) => b.right + b.wrong - (a.right + a.wrong) || b.missed - a.missed || a.category.localeCompare(b.category));

  const evidence = await readEvidence(checks.results ?? [], flags.results ?? [], rows, settings);
  return { version: REVIEW_PROMPT_VERSION, min: REVIEW_TUNING_MIN, categories, evidence, readiness: reviewReadiness(evidence) };
}
