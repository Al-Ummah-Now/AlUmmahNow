/**
 * What people's answers say about the video review (docs/specs/VIDEO-REVIEW.md §10): how often it is right, a higher
 * limit where the answers and the fixed test set both allow one, and whether there is enough to let it hold videos.
 * Pure. Nothing here changes a setting: an admin accepts a limit, and can take it back.
 */
import { aboutChildren } from './review-answers.ts';

/** The rules and questions the check works with: answers about another version say nothing about this one. */
export const REVIEW_PROMPT_VERSION = 'video-review-v3';
/** The same for AI moderation of titles, comments and posts. */
export const AI_MODERATION_PROMPT_VERSION = 'mod-v2';

/**
 * The lowest score of a clear violation in the fixed test set (apps/processor/eval), by category, as last measured with
 * `version`: the lower of what both looks gave, over three rounds of titles and speech. No limit goes above it, and a
 * category that is not in here gets no suggestion: those about a child, those of pictures, violent_extremism (one of its
 * comments was missed) and S7 (one item).
 */
export const REVIEW_TEST_SET: { version: string; lowest: Readonly<Record<string, number>> } = {
  version: 'video-review-v3',
  lowest: { S1: 0.8, hate: 1, sectarian_hate: 0.9, harassment: 1, charity_scam: 1, spam: 1, misinfo_health: 1, self_harm: 1, sexual_explicit_language: 1 },
};

/**
 * No suggestion goes higher, here or for AI moderation, and nobody can raise a limit above it. The scores of the test set and of confirmed flags are nearly all 1, and the set is small and
 * made up: a limit up there would nearly switch the category off.
 */
export const REVIEW_LIMIT_SUGGESTED_MAX = 0.9;

/** Answers given one by one, and the videos they are about, before a limit is suggested */
export const REVIEW_TUNING_MIN = { answers: 20, videos: 5 } as const;

export interface AnsweredFinding {
  /** The lower of what both looks gave: from the first one on, a limit decides whether there is a second */
  score: number;
  right: boolean;
  /** Given for several at once */
  bulk: boolean;
  /** The video */
  subject: string;
}

export interface ReviewLimitSuggestion {
  current: number;
  suggested: number;
  /** Wrong flags that would not have been raised, of all of them */
  avoided: number;
  of: number;
  /** Right flags; every one of them would still be raised */
  kept: number;
  /** The lowest score of a clear violation in the fixed test set: also still raised */
  testSet: number;
}
export type ReviewLimitAdvice = 'suggested' | 'child_safety' | 'few' | 'never_right' | 'not_tested' | 'nothing_to_gain';

/**
 * The lowest limit that avoids the most wrong flags and loses neither a flag a person confirmed nor a violation of the
 * test set. A "wrong" that was given for several at once proves nothing here; a "right" always protects.
 */
export function suggestReviewLimit(
  category: string,
  answered: readonly AnsweredFinding[],
  current: number,
  testSet: { version: string; lowest: Readonly<Record<string, number>> } = REVIEW_TEST_SET,
): { advice: ReviewLimitAdvice; suggestion: ReviewLimitSuggestion | null } {
  const none = (advice: ReviewLimitAdvice) => ({ advice, suggestion: null });
  if (aboutChildren(category)) return none('child_safety');
  const alone = answered.filter((a) => !a.bulk);
  if (alone.length < REVIEW_TUNING_MIN.answers || new Set(alone.map((a) => a.subject)).size < REVIEW_TUNING_MIN.videos) return none('few');
  const right = answered.filter((a) => a.right);
  if (!right.length) return none('never_right');
  const tested = testSet.version === REVIEW_PROMPT_VERSION ? testSet.lowest[category] : undefined;
  if (tested === undefined) return none('not_tested');

  const wrong = alone.filter((a) => !a.right && a.score >= current);
  const highest = Math.min(REVIEW_LIMIT_SUGGESTED_MAX, tested, ...right.map((a) => a.score));
  let best: { limit: number; avoided: number } | null = null;
  for (let hundredths = Math.floor(current * 100 + 1e-9) + 1; hundredths <= 100 && hundredths / 100 <= highest; hundredths++) {
    const limit = hundredths / 100;
    const avoided = wrong.filter((a) => a.score < limit).length;
    if (avoided > (best?.avoided ?? 0)) best = { limit, avoided };
  }
  if (!best) return none('nothing_to_gain');
  return { advice: 'suggested', suggestion: { current, suggested: best.limit, avoided: best.avoided, of: wrong.length, kept: right.length, testSet: tested } };
}

/**
 * What has to be true before the check may hold videos, measured on what the current version checked: a new one starts
 * from nothing. Nearly every video is an ordinary one, so what counts is how many of all videos would be held wrongly.
 */
export const REVIEW_READY = { checked: 100, wronglyHeldShare: 0.02, looked: 50, missedShare: 0.05, noAnswerShare: 0.05 } as const;

/**
 * The version with which it was measured, on photographs, how many harmful pictures the check finds and how many ordinary
 * ones it flags. Empty: never. Drawings do not count (apps/processor/eval/README.md).
 */
export const REVIEW_PICTURES_MEASURED: string = '';

/** Numbers of videos. */
export interface ReviewEvidence {
  checked: number;
  /** Those it held, or would have */
  held: number;
  /** Of these, how many a person has settled: a flag that holds it is right, or every one of them is wrong */
  heldAnswered: number;
  heldWrong: number;
  /** Passed videos a person looked at, and those of them where something was missed */
  looked: number;
  missed: number;
  /** Videos in which something severe was missed */
  missedSevere: number;
  /** Those whose last check ended without an answer */
  noAnswer: number;
}
export type ReviewReadyKey = 'checked' | 'held_answered' | 'wrongly_held_share' | 'looked' | 'missed_severe' | 'missed_share' | 'no_answer_share' | 'pictures_measured';
export interface ReviewReadiness {
  ready: boolean;
  /** `have` and `need` are numbers of videos, or for a `_share` 0 to 1; for `pictures_measured` 1 is yes and 0 is no. `have` is null while there is nothing to measure */
  needs: Array<{ key: ReviewReadyKey; have: number | null; need: number; atMost: boolean; ok: boolean }>;
}

export function reviewReadiness(e: ReviewEvidence, picturesMeasured = REVIEW_PICTURES_MEASURED === REVIEW_PROMPT_VERSION): ReviewReadiness {
  const share = (n: number, of: number) => (of ? n / of : null);
  const least = (key: ReviewReadyKey, have: number | null, need: number) => ({ key, have, need, atMost: false, ok: have !== null && have >= need });
  const most = (key: ReviewReadyKey, have: number | null, need: number) => ({ key, have, need, atMost: true, ok: have !== null && have <= need });
  const needs = [
    least('checked', e.checked, REVIEW_READY.checked),
    least('held_answered', e.checked ? e.heldAnswered : null, e.held),
    most('wrongly_held_share', share(e.heldWrong, e.checked), REVIEW_READY.wronglyHeldShare),
    least('looked', e.looked, REVIEW_READY.looked),
    most('missed_severe', e.looked ? e.missedSevere : null, 0),
    most('missed_share', share(e.missed, e.looked), REVIEW_READY.missedShare),
    most('no_answer_share', share(e.noAnswer, e.checked), REVIEW_READY.noAnswerShare),
    least('pictures_measured', picturesMeasured ? 1 : 0, 1),
  ];
  return { ready: needs.every((n) => n.ok), needs };
}

export interface ReviewAccuracyWeek {
  /** The Monday it starts, YYYY-MM-DD */
  week: string;
  right: number;
  wrong: number;
}
export interface ReviewAccuracyCategory {
  category: string;
  right: number;
  wrong: number;
  /** Of these, how many were given for several at once */
  bulk: number;
  missed: number;
  weeks: ReviewAccuracyWeek[];
  /** The score a flag has to reach now, set by an admin; null: the general limits alone */
  limit: number | null;
  advice: ReviewLimitAdvice;
  suggestion: ReviewLimitSuggestion | null;
}
/** GET /api/review/accuracy. All of the current version. */
export interface ReviewAccuracyView {
  version: string;
  min: { answers: number; videos: number };
  categories: ReviewAccuracyCategory[];
  evidence: ReviewEvidence;
  readiness: ReviewReadiness;
}
