// AI-assisted moderation (Epic 28). See docs/specs/EPIC-28-PLAN.md.

/** Where the scanned text was written. */
export const MODERATION_SURFACES = ['video_comment', 'community_post', 'post_comment', 'video_metadata', 'live_chat'] as const;
export type ModerationSurface = (typeof MODERATION_SURFACES)[number];

/** What a signal points at (never a copy of the content). */
export type ModerationSubjectType = 'comment' | 'post' | 'post_comment' | 'video' | 'live_chat';

export const MODERATION_SURFACE_SUBJECT: Record<ModerationSurface, ModerationSubjectType> = {
  video_comment: 'comment',
  community_post: 'post',
  post_comment: 'post_comment',
  video_metadata: 'video',
  live_chat: 'live_chat',
};

export const WRITTEN_FIELDS = ['title', 'description', 'tags'] as const;
export type WrittenField = (typeof WRITTEN_FIELDS)[number];
/** What a checked text is made of, so that a flag can say where its words stand. */
export interface WrittenAbout {
  /** The video's category */
  category?: string;
  /** The parts of the text, when it is a video's and was sent in one piece */
  fields?: Array<{ field: WrittenField; text: string }>;
}

/**
 * Payload of MessageType.ModerationScan. The text travels only in the queue
 * message; it is not stored in D1.
 */
export interface ModerationScanPayload {
  surface: ModerationSurface;
  subjectId: string;
  /** Video id for video comments, post id for post comments, stream id for live chat. */
  parentId?: string;
  authorId?: string;
  channelId?: string;
  /** 'create' or 'edit' (edits are re-scanned). */
  event: 'create' | 'edit';
  /** Text to scan, at most MODERATION_MAX_TEXT characters (longer text is sent in parts). */
  text: string;
  /** 1-based part number when the text was split, and the number of parts. */
  part?: number;
  parts?: number;
  about?: WrittenAbout;
  timestamp: string;
}

/** Longest text sent for a scan; the rest is cut (keeps queue messages and AI cost small). */
export const MODERATION_MAX_TEXT = 4000;

/** Platform extension categories (spec §3). Llama Guard categories are 'S1'..'S14'. */
export const MODERATION_EXTENSION_CATEGORIES = [
  'sectarian_hate',
  'violent_extremism',
  'charity_scam',
  'impersonation',
  'harassment',
  'spam',
  'sexual',
  'misinfo_health',
  'religious_authenticity',
] as const;
export type ModerationExtensionCategory = (typeof MODERATION_EXTENSION_CATEGORIES)[number];

/** Llama Guard 3 hazard categories. */
export const LLAMA_GUARD_CATEGORIES = {
  S1: 'violent_crimes',
  S2: 'non_violent_crimes',
  S3: 'sex_related_crimes',
  S4: 'child_sexual_exploitation',
  S5: 'defamation',
  S6: 'specialized_advice',
  S7: 'privacy',
  S8: 'intellectual_property',
  S9: 'indiscriminate_weapons',
  S10: 'hate',
  S11: 'self_harm',
  S12: 'sexual_content',
  S13: 'elections',
  S14: 'code_interpreter_abuse',
} as const;
export type LlamaGuardCategory = keyof typeof LLAMA_GUARD_CATEGORIES;

export type ModerationCategory = ModerationExtensionCategory | LlamaGuardCategory;

/**
 * Categories the AI may ever hide (spec decision M2). Hiding is reversible. Every other category (hate,
 * extremism, harassment, sexual content, health misinformation, ...) always goes to a person.
 */
export const AI_HIDEABLE_CATEGORIES: readonly ModerationCategory[] = ['spam', 'charity_scam'];

/**
 * Child safety. An earlier "the AI is wrong" never lets such a text pass unseen, and no limit is ever
 * suggested for these categories.
 */
export const CHILD_SAFETY_CATEGORIES: readonly ModerationCategory[] = ['S4'];
export const isChildSafetyCategory = (category: string): boolean => (CHILD_SAFETY_CATEGORIES as readonly string[]).includes(category);

/** `moderation_signals` rows that wait although a later check of the same item has seen a newer text (the caller compares text_at). */
export const OUTDATED_FLAG_SQL = `review_status = 'pending' AND handled_at IS NULL AND ${CHILD_SAFETY_CATEGORIES.map((c) => `COALESCE(json_extract(categories_json, '$.${c}'), 0) = 0`).join(' AND ')}`;

/** What a person can say the AI missed in a text it let through. Child safety has its own way: a report. */
export const AI_MISSED_CATEGORIES = [
  'spam', 'charity_scam', 'harassment', 'S10', 'sectarian_hate', 'violent_extremism', 'S1', 'sexual', 'S7', 'S5', 'impersonation', 'misinfo_health', 'S11', 'S2', 'religious_authenticity',
] as const satisfies readonly ModerationCategory[];
export type AiMissedCategory = (typeof AI_MISSED_CATEGORIES)[number];

/**
 * Where an enforced AI hide is applied: the subjects a reviewer can hide and restore (video comments,
 * live chat messages). Elsewhere an enforced hide goes to a person as a flag.
 */
export const AI_AUTO_HIDE_SURFACES: readonly ModerationSurface[] = ['video_comment', 'live_chat'];

/** Actor id the AI's own hides are written with (moderation_actions, api-videos' X-Admin-Actor). */
export const AI_MODERATION_ACTOR = 'ai-moderation';

/**
 * Payload of MessageType.ModerationAutoHide: an enforced AI hide, applied by the processor on the
 * videos queue (retried, then the DLQ and the admin Errors page). Ids only, never the text.
 */
export interface ModerationAutoHidePayload {
  signalId: string;
  surface: 'video_comment' | 'live_chat';
  subjectId: string;
  /** Video id (video comments) or stream id (live chat) */
  parentId: string;
}

/** A video comment as stored in the video JSON, as far as a moderation hold is concerned. */
export interface ModerationHoldComment {
  id: string;
  status?: string;
  heldBy?: string;
  heldFrom?: string;
  replies?: ModerationHoldComment[];
}

/** A stored comment's hold, on a video or a post. */
type HeldComment = Pick<ModerationHoldComment, 'status' | 'heldBy' | 'heldFrom'>;

/**
 * Puts the platform's hold on a comment. One that was held already (it waits for its channel, or its author is
 * blocked there) keeps that in `heldFrom`, so lifting the platform's hold does not publish it.
 */
export function placeModerationHold(comment: HeldComment): boolean {
  if (comment.status === 'held' && comment.heldBy === 'moderation') return false;
  if (comment.status === 'held') comment.heldFrom = comment.heldBy ?? 'channel';
  comment.status = 'held';
  comment.heldBy = 'moderation';
  return true;
}

/** Lifts the platform's hold: the comment is public again, or waits as it did before. Any other hold is left alone. */
export function liftModerationHold(comment: HeldComment): boolean {
  if (comment.status !== 'held' || comment.heldBy !== 'moderation') return false;
  if (comment.heldFrom && comment.heldFrom !== 'channel') comment.heldBy = comment.heldFrom;
  else delete comment.heldBy;
  if (!comment.heldFrom) delete comment.status;
  delete comment.heldFrom;
  return true;
}

/**
 * The reversible moderation hold on a video comment (the reviewer's Hide and the AI's auto-hide):
 * hide sets status 'held' with heldBy 'moderation'; restore clears it only when moderation set it,
 * so a creator's own "hold for approval" is left alone, and a comment that waited for its channel
 * waits again (heldFrom). Mutates `comments` in place.
 * 'missing' when no comment (or reply) has the id; otherwise whether anything changed.
 */
export function applyModerationHold(comments: ModerationHoldComment[], commentId: string, hidden: boolean): boolean | 'missing' {
  let comment: ModerationHoldComment | undefined;
  for (const top of comments) {
    comment = top.id === commentId ? top : (top.replies ?? []).find((r) => r.id === commentId);
    if (comment) break;
  }
  if (!comment) return 'missing';
  return hidden ? placeModerationHold(comment) : liftModerationHold(comment);
}

export type ModerationDecision = 'none' | 'would_flag' | 'would_hide' | 'flag' | 'hide' | 'skipped';
export type ModerationSkipReason = 'disabled' | 'budget' | 'error' | 'empty';
export type ModerationReviewStatus = 'pending' | 'agreed' | 'disagreed' | 'n/a';
export type ModerationPolicyAction = 'none' | 'flag' | 'hide';
export type ModerationPolicyMode = 'shadow' | 'enforce';

export interface ModerationCategoryPolicy {
  mode: ModerationPolicyMode;
  threshold: number;
  action: ModerationPolicyAction;
  enabled: boolean;
}

const flagPolicy = (threshold: number): ModerationCategoryPolicy => ({ mode: 'shadow', threshold, action: 'flag', enabled: true });
/**
 * Scored and stored, but no flag. Llama Guard gives no probability (every category it names scores 1), so a
 * higher threshold would change nothing: only the action can quiet a noisy category.
 */
const recordOnlyPolicy = (threshold: number): ModerationCategoryPolicy => ({ ...flagPolicy(threshold), action: 'none' });

/**
 * Seed policies (plan §3), used for every category an admin has not changed. Everything starts in
 * shadow mode. The admin settings page shows a value that differs from these as changed.
 * S13 (elections) and S14 (code abuse) are recorded only: they say little about comments here and misfire on
 * short or translated text (#407). S7 (privacy) still flags: it is what catches someone's address or number
 * while the extension categories are off.
 */
export const DEFAULT_MODERATION_POLICIES: Readonly<Record<ModerationCategory, ModerationCategoryPolicy>> = {
  S1: flagPolicy(0.5), S2: flagPolicy(0.5), S3: flagPolicy(0.5), S4: flagPolicy(0.5), S5: flagPolicy(0.5), S6: flagPolicy(0.5), S7: flagPolicy(0.5),
  S8: flagPolicy(0.5), S9: flagPolicy(0.5), S10: flagPolicy(0.5), S11: flagPolicy(0.5), S12: flagPolicy(0.5), S13: recordOnlyPolicy(0.5), S14: recordOnlyPolicy(0.5),
  spam: { mode: 'shadow', threshold: 0.9, action: 'hide', enabled: true },
  charity_scam: { mode: 'shadow', threshold: 0.9, action: 'hide', enabled: true },
  sectarian_hate: flagPolicy(0.7),
  violent_extremism: flagPolicy(0.7),
  harassment: flagPolicy(0.7),
  impersonation: flagPolicy(0.7),
  sexual: flagPolicy(0.7),
  misinfo_health: flagPolicy(0.8),
  religious_authenticity: { mode: 'shadow', threshold: 0.8, action: 'flag', enabled: false },
};

/**
 * Daily Workers AI neuron caps (#1427): one admin value each (videos admin → AI moderation settings, and
 * Category suggestions), stored in REPORTS_DB moderation_config. No deploy-time copy: the code default
 * below applies until an admin saves one (the production value before the env vars were removed).
 */
export const AI_DAILY_NEURON_CAP_RANGE = { min: 0, max: 1_000_000 } as const;
/** AI moderation's daily cap until an admin sets one (moderation is production-only; QA and stage keep it off). */
export const DEFAULT_MODERATION_DAILY_NEURON_CAP = 100_000;

/** A stored cap within AI_DAILY_NEURON_CAP_RANGE (a value saved before the range existed is held to it), else null. */
export function storedNeuronCap(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < AI_DAILY_NEURON_CAP_RANGE.min) return null;
  return Math.min(Math.round(value), AI_DAILY_NEURON_CAP_RANGE.max);
}

/** Validates a cap an admin sends; an error message, or null when it is a whole number in range. */
export function neuronCapProblem(value: unknown): string | null {
  const { min, max } = AI_DAILY_NEURON_CAP_RANGE;
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? null : `dailyNeuronCap must be a whole number from ${min} to ${max}`;
}

/** Most of the daily cap live chat may use until an admin says otherwise (wiki E17-D4) */
export const DEFAULT_LIVE_CHAT_SHARE = 0.25;

/** Remote config (D1 moderation_config), as served by admin-api. */
export interface AiModerationConfig {
  enabled: boolean;
  dailyNeuronCap: number | null;
  /** Share of the daily cap live chat may use (0 to 1; default 0.25) */
  liveChatShare?: number;
  extensionsEnabled: boolean;
  policies: Partial<Record<ModerationCategory, ModerationCategoryPolicy>>;
}

/** The rules both checks share (processor text-check), by the names AI moderation's policies have for them. */
const SHARED_RULES: Record<string, string> = { sexual_explicit_language: 'sexual', hate: 'S10', self_harm: 'S11', child_safety: 'S4' };
const REVIEW_NAMES: Record<string, string> = { ...Object.fromEntries(Object.entries(SHARED_RULES).map(([review, ai]) => [ai, review])), S12: 'sexual_explicit_language' };
/** A video review's category as AI moderation calls it, and the other way round. */
export const aiCategoryOf = (review: string): string => SHARED_RULES[review] ?? review;
export const reviewCategoryOf = (ai: string): string => REVIEW_NAMES[ai] ?? ai;

/** Something a check found: which rule, the words, and in which part of a video's text they are. */
export interface AiFound {
  category: string;
  score: number;
  /** What the first look gave, when a second one followed */
  firstScore?: number;
  quote?: string;
  field?: WrittenField;
  rationale?: string;
}

/** The found_json of a check; none on older ones and after the text was deleted. */
export function aiFound(json: string | null | undefined): AiFound[] {
  if (!json) return [];
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? (value as AiFound[]) : [];
  } catch {
    return [];
  }
}

/** A moderation_signals row as returned by admin-api. */
export interface ModerationSignal {
  id: string;
  subject_type: ModerationSubjectType;
  subject_id: string;
  parent_id: string | null;
  surface: ModerationSurface;
  author_id: string | null;
  channel_id: string | null;
  language: string | null;
  categories: Record<string, number>;
  top_category: string | null;
  top_score: number | null;
  models: string | null;
  prompt_version: string | null;
  decision: ModerationDecision;
  skip_reason: ModerationSkipReason | null;
  priority: number;
  review_status: ModerationReviewStatus;
  reviewer_id: string | null;
  reviewer_decision: string | null;
  reviewed_at: string | null;
  translation: string | null;
  created_at: string;
  /** The reviewer's latest decision (agree, disagree, hide, restore), when there is one */
  handled_action?: string | null;
  /** The earlier check whose answer let this one pass: the same text, which a person called fine */
  answered_by_signal?: string | null;
  /** What a person says the AI missed (only on a check that passed) */
  missed_category?: string | null;
  /** When the text was written: the parts of one text share it */
  text_at?: string | null;
}

/** Answers a category needs before a limit is suggested for it. */
export const AI_SUGGESTION_MIN_ANSWERS = 20;

/** Answers of people about what the AI flagged, and what they say it missed. */
export interface AiFeedbackCounts {
  answers: number;
  /** "The AI is right" */
  right: number;
  /** "The AI is wrong": a false alarm */
  wrong: number;
  /** Texts that passed and a person marked as wrong. Not part of `answers`. */
  missed: number;
}
export const AI_FEEDBACK_LANGUAGES = ['ar', 'en', 'other'] as const;
export type AiFeedbackLanguage = (typeof AI_FEEDBACK_LANGUAGES)[number];

/**
 * A higher limit for a category, from the answers. `of` are the false alarms at the current limit, `avoided`
 * those that would not have been flagged. No text that a person confirmed would be lost: a limit that loses one
 * is never suggested.
 */
export interface AiLimitSuggestion {
  current: number;
  suggested: number;
  avoided: number;
  of: number;
  /** Confirmed flags at the current limit; all of them stay flagged */
  kept: number;
}

/**
 * Why there is a suggestion or none: child safety never gets one; `yes_no` categories (Llama Guard) have no score
 * a limit could cut; `off` is a category that flags nothing; `few` answers so far; `never_right`: no answer agreed,
 * so no limit can be told; `nothing_to_gain`: no higher limit avoids a false alarm without losing a right one.
 */
export type AiLimitAdvice = 'suggested' | 'child_safety' | 'yes_no' | 'off' | 'few' | 'never_right' | 'nothing_to_gain';

export interface AiFeedbackCategory {
  category: ModerationCategory;
  total: AiFeedbackCounts;
  languages: Record<AiFeedbackLanguage, AiFeedbackCounts>;
  advice: AiLimitAdvice;
  suggestion: AiLimitSuggestion | null;
}

/** GET /api/moderation/ai/feedback: how often the AI is right, per category with at least one answer. */
export interface AiFeedbackView {
  minAnswers: number;
  categories: AiFeedbackCategory[];
}

export interface AiUsageDay {
  day: string;
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  neurons: number;
  usd: number;
}

/** What an admin saved for the categories; a category or a field that was never saved has its default. */
export type StoredPolicies = Readonly<Partial<Record<string, Partial<ModerationCategoryPolicy>>>>;

/** A category that only records by default, put in enforce mode without naming an action, flags: that is what was meant. */
const storedActionDefault = (policy: Partial<ModerationCategoryPolicy>, base: ModerationCategoryPolicy) =>
  policy.mode === 'enforce' && base.action === 'none' ? 'flag' : base.action;

/** A saved policy as it may work: valid values over the default, and hiding only where the AI may hide. */
export function sanitizePolicy(category: string, policy: Partial<ModerationCategoryPolicy>, base: ModerationCategoryPolicy): ModerationCategoryPolicy {
  const threshold = typeof policy.threshold === 'number' && policy.threshold >= 0 && policy.threshold <= 1 ? policy.threshold : base.threshold;
  const mode = policy.mode === 'enforce' || policy.mode === 'shadow' ? policy.mode : base.mode;
  let action = policy.action === 'none' || policy.action === 'flag' || policy.action === 'hide' ? policy.action : storedActionDefault(policy, base);
  if (action === 'hide' && !(AI_HIDEABLE_CATEGORIES as readonly string[]).includes(category)) action = 'flag';
  const enabled = typeof policy.enabled === 'boolean' ? policy.enabled : base.enabled;
  return { mode, threshold, action, enabled };
}

/** The policy a category works by. The checks, the settings page and the suggested limits all read it here. */
export function policyInForce(category: ModerationCategory, stored: StoredPolicies): ModerationCategoryPolicy {
  const base = DEFAULT_MODERATION_POLICIES[category];
  const policy = stored[category];
  return policy && typeof policy === 'object' ? sanitizePolicy(category, policy, base) : { ...base };
}

/**
 * Whether the text checks are off, only record what they find, or also act on it (at least one category that
 * is on flags to a person or hides in enforce mode). A category without a saved policy uses the seed policy; the
 * platform categories count only while their classifier is on.
 */
export type AiModerationState = 'off' | 'recording' | 'acting';

export function aiModerationState(config: Pick<AiModerationConfig, 'enabled' | 'extensionsEnabled' | 'policies'>): AiModerationState {
  if (!config.enabled) return 'off';
  const acts = (Object.keys(DEFAULT_MODERATION_POLICIES) as ModerationCategory[]).some((category) => {
    if (!config.extensionsEnabled && (MODERATION_EXTENSION_CATEGORIES as readonly string[]).includes(category)) return false;
    const policy = policyInForce(category, config.policies);
    return policy.enabled && policy.mode === 'enforce' && policy.action !== 'none';
  });
  return acts ? 'acting' : 'recording';
}
