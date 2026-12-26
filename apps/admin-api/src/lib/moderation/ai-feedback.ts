/**
 * What people's answers say about the AI (docs/specs/AI-MODERATION.md §6): how often it is right, per category and
 * language, and a higher limit where the answers show that one would avoid false alarms.
 *
 * Only answered flags are counted, so this measures false alarms. What the AI missed is known only where a person
 * marked a passed text (missed_category). Nothing here changes a setting: an admin applies a suggestion and saves.
 */
import {
  AI_FEEDBACK_LANGUAGES,
  AI_MODERATION_PROMPT_VERSION,
  AI_SUGGESTION_MIN_ANSWERS,
  isChildSafetyCategory,
  LLAMA_GUARD_CATEGORIES,
  policyInForce,
  REVIEW_LIMIT_SUGGESTED_MAX,
  type AiFeedbackCategory,
  type AiFeedbackCounts,
  type AiFeedbackLanguage,
  type AiFeedbackView,
  type AiLimitAdvice,
  type AiLimitSuggestion,
  type AiModerationConfig,
  type ModerationCategory,
  type ModerationCategoryPolicy,
} from '@al-ummah/shared-types';
import { ALL_CATEGORIES, parseScores, readConfig, type D1Like } from '../aiModeration';
import { noCaseAboutSignalSql } from '../csam';

/** Newest answers a suggestion is worked out from. */
export const SUGGESTION_ROWS = 5000;

/** A flag a person answered: every score of the text, and whether the AI was right. */
export interface AnsweredFlag {
  scores: Record<string, number>;
  right: boolean;
  /** Given for several at once: a "wrong" then proves nothing here, a "right" still protects */
  bulk?: boolean;
}

type Policies = AiModerationConfig['policies'];
const policyOf = (category: string, policies: Policies): ModerationCategoryPolicy => policyInForce(category as ModerationCategory, policies);
const flags = (policy: ModerationCategoryPolicy) => policy.enabled && policy.action !== 'none';

/**
 * The higher limit, up to 0.90, that avoids the most false alarms and loses no flag a person confirmed; among equals the lowest.
 * A false alarm counts as avoided only when no other category would still flag the text. Limits have two decimals.
 */
export function limitSuggestion(category: ModerationCategory, answered: readonly AnsweredFlag[], policies: Policies, minAnswers = AI_SUGGESTION_MIN_ANSWERS): { advice: AiLimitAdvice; suggestion: AiLimitSuggestion | null } {
  const alone = answered.filter((a) => !a.bulk);
  const none = (advice: AiLimitAdvice) => ({ advice, suggestion: null });
  if (isChildSafetyCategory(category)) return none('child_safety');
  if (category in LLAMA_GUARD_CATEGORIES) return none('yes_no');
  const policy = policyOf(category, policies);
  if (!flags(policy)) return none('off');
  if (alone.length < minAnswers) return none('few');
  if (!answered.some((a) => a.right)) return none('never_right');

  const score = (a: AnsweredFlag) => a.scores[category] ?? 0;
  const flagged = answered.filter((a) => score(a) >= policy.threshold);
  const right = flagged.filter((a) => a.right);
  // With no confirmed flag at this limit the answers do not say how high it may go
  if (!right.length) return none('nothing_to_gain');
  const wrong = flagged.filter((a) => !a.right && !a.bulk);
  const others = ALL_CATEGORIES.filter((c) => c !== category).map((c) => [c, policyOf(c, policies)] as const).filter(([, p]) => flags(p));
  const avoidable = wrong.filter((a) => !others.some(([c, p]) => (a.scores[c] ?? 0) >= p.threshold));

  const highest = Math.min(REVIEW_LIMIT_SUGGESTED_MAX, ...right.map(score));
  let best: { limit: number; avoided: number } | null = null;
  for (let hundredths = Math.floor(policy.threshold * 100 + 1e-9) + 1; hundredths <= 100 && hundredths / 100 <= highest; hundredths++) {
    const limit = hundredths / 100;
    const avoided = avoidable.filter((a) => score(a) < limit).length;
    if (avoided > (best?.avoided ?? 0)) best = { limit, avoided };
  }
  if (!best) return none('nothing_to_gain');
  return { advice: 'suggested', suggestion: { current: policy.threshold, suggested: best.limit, avoided: best.avoided, of: wrong.length, kept: right.length } };
}

const noCounts = (): AiFeedbackCounts => ({ answers: 0, right: 0, wrong: 0, missed: 0 });
const ANSWERED_SQL = "s.decision IN ('would_flag', 'would_hide', 'flag', 'hide') AND s.review_status IN ('agreed', 'disagreed')";
const languageOf = (value: string | null): AiFeedbackLanguage => (AI_FEEDBACK_LANGUAGES as readonly string[]).includes(value ?? '') ? (value as AiFeedbackLanguage) : 'other';

/** `withheld`: the reader is no super admin, so nothing under a takedown is counted, nor used for a suggestion. */
export async function readFeedback(db: D1Like, withheld: boolean): Promise<AiFeedbackView> {
  const shown = withheld ? ` AND ${noCaseAboutSignalSql('s')}` : '';
  const [config, answers, missed, scored] = await Promise.all([
    readConfig(db),
    db
      .prepare(`SELECT s.top_category AS category, s.language AS language, s.review_status AS status, COUNT(*) AS n FROM moderation_signals s WHERE ${ANSWERED_SQL}${shown} GROUP BY 1, 2, 3`)
      .all<{ category: string | null; language: string | null; status: string; n: number }>(),
    db
      .prepare(`SELECT s.missed_category AS category, s.language AS language, COUNT(*) AS n FROM moderation_signals s WHERE s.missed_category IS NOT NULL AND s.decision = 'none'${shown} GROUP BY 1, 2`)
      .all<{ category: string; language: string | null; n: number }>(),
    db
      .prepare(`SELECT s.top_category AS category, s.categories_json AS scores, s.review_status AS status, s.review_bulk AS bulk FROM moderation_signals s WHERE ${ANSWERED_SQL}${shown} AND s.prompt_version = ? ORDER BY s.reviewed_at DESC LIMIT ?`)
      // Scores of other rules say nothing about these
      .bind(AI_MODERATION_PROMPT_VERSION, SUGGESTION_ROWS)
      .all<{ category: string | null; scores: string; status: string; bulk: number }>(),
  ]);

  const byCategory = new Map<string, Pick<AiFeedbackCategory, 'total' | 'languages'>>();
  const count = (category: string | null, language: string | null, change: (c: AiFeedbackCounts) => void) => {
    if (!category || !ALL_CATEGORIES.includes(category)) return;
    const entry = byCategory.get(category) ?? { total: noCounts(), languages: { ar: noCounts(), en: noCounts(), other: noCounts() } };
    byCategory.set(category, entry);
    change(entry.total);
    change(entry.languages[languageOf(language)]);
  };
  for (const row of answers.results ?? []) {
    count(row.category, row.language, (c) => {
      c.answers += Number(row.n);
      c[row.status === 'agreed' ? 'right' : 'wrong'] += Number(row.n);
    });
  }
  for (const row of missed.results ?? []) count(row.category, row.language, (c) => void (c.missed += Number(row.n)));

  const flagsOf = new Map<string, AnsweredFlag[]>();
  for (const row of scored.results ?? []) {
    if (!row.category) continue;
    const list = flagsOf.get(row.category) ?? [];
    flagsOf.set(row.category, list);
    list.push({ scores: parseScores(row.scores), right: row.status === 'agreed', bulk: !!row.bulk });
  }

  const categories = [...byCategory].map(([category, counts]): AiFeedbackCategory => ({
    category: category as ModerationCategory,
    ...counts,
    ...limitSuggestion(category as ModerationCategory, flagsOf.get(category) ?? [], config.policies),
  }));
  // The most answered first, so what the numbers say most about is at the top
  categories.sort((a, b) => b.total.answers - a.total.answers || b.total.missed - a.total.missed || a.category.localeCompare(b.category));
  return { minAnswers: AI_SUGGESTION_MIN_ANSWERS, categories };
}
