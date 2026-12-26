/**
 * How often the video review is right, by what people answered, and what follows from it (docs/specs/VIDEO-REVIEW.md
 * §12): limits an admin may accept, and whether there is enough to let it hold videos. Items under a case are left out.
 */
import {
  isSevereReviewCategory,
  REVIEW_PROMPT_VERSION,
  REVIEW_TEST_SET,
  REVIEW_TUNING_MIN,
  reviewFindingHolds,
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
const CHECK_DAYS = 14;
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
  category: string;
  answer: 'right' | 'wrong' | 'missed' | 'clean';
  bulk: number;
  score: number | null;
  first_score: number | null;
  subject: string;
  updated_at: string;
}

export async function readAccuracy(db: D1Database, settings: VideoReviewSettings, now = new Date(), testSet = REVIEW_TEST_SET): Promise<ReviewAccuracyView> {
  const [answers, checks] = await Promise.all([
    db
      .prepare(
        `SELECT category, answer, bulk, score, first_score, subject_type || '/' || subject_id AS subject, updated_at
         FROM content_review_answers WHERE usable = 1 AND prompt_version = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .bind(REVIEW_PROMPT_VERSION, ANSWERS_MAX)
      .all<Row>(),
    db
      .prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN route <> 'approve' AND COALESCE(hold_cause, '') IN ('check_failed', 'budget') THEN 1 ELSE 0 END) AS failed FROM content_reviews WHERE checked_at >= ? AND prompt_version = ?")
      .bind(new Date(now.getTime() - CHECK_DAYS * DAY).toISOString(), REVIEW_PROMPT_VERSION)
      .first<{ n: number; failed: number | null }>(),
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

  const alone = rows.filter((r) => !r.bulk);
  const videos = (keep: (r: Row) => boolean) => new Set(alone.filter(keep).map((r) => r.subject));
  const missed = videos((r) => r.answer === 'missed');
  const evidence: ReviewEvidence = {
    answered: videos((r) => r.answer === 'right' || r.answer === 'wrong').size,
    right: videos((r) => r.answer === 'right').size,
    looked: new Set([...videos((r) => r.answer === 'clean'), ...missed]).size,
    missed: missed.size,
    missedSevere: videos((r) => r.answer === 'missed' && isSevereReviewCategory(r.category)).size,
    checks: Number(checks?.n ?? 0),
    noAnswer: Number(checks?.failed ?? 0),
  };
  return { version: REVIEW_PROMPT_VERSION, min: REVIEW_TUNING_MIN, categories, evidence, readiness: reviewReadiness(evidence) };
}
