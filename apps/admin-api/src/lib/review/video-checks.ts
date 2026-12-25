/**
 * What the automatic checks said about one video, for its admin page (docs/specs/VIDEO-REVIEW.md §6). Two checks
 * that know nothing of each other: AI moderation reads the title and description (moderation_signals), and the
 * review of uploads looks at the picture and sound (content_reviews). A pass of one says nothing about the other.
 *
 * Same access as the two queues: a video under a takedown reads like one that was never here for anyone but super
 * admins, and a review with the senior reviewers (or an appeal of one) says only that to everyone else.
 */
import {
  escalatedReviewSql,
  reviewLineSql,
  aiModerationState,
  isSeniorReviewer,
  type AiQueueOutcome,
  type AiModerationConfig,
  type ModerationDecision,
  type ModerationReviewStatus,
  type ModerationSkipReason,
  type NotCheckedWhy,
  type VideoChecks,
  type VideoMediaCheck,
  type VideoReviewMode,
  type VideoTextCheck,
} from '@al-ummah/shared-types';
import type { D1Database } from '../types';
import { hiddenFrom, isHiddenItem } from '../moderation/takedown';
import { personName } from './names';
import { type Reviewer, type ReviewEnv, type ReviewRow } from './queue';

/** For checks from before text_at was kept: rows this close to the newest one are taken for the same check. */
const ONE_CHECK_MS = 10 * 60_000;
/** Checks of the title, the description or the thumbnail alone: they say nothing about the picture and sound. */
const PARTIAL_TRIGGERS = ['metadata_edit', 'thumbnail'];

const nobody = { by_name: null, by_name_en: null, by_name_ar: null };

async function person(env: ReviewEnv, id: string | null, email?: string | null) {
  if (!id) return { ...nobody, by_name: email ?? null };
  const { name, en, ar } = await personName(env, id);
  return { by_name: name ?? email ?? null, by_name_en: en, by_name_ar: ar };
}

interface SignalRow {
  id: string;
  decision: ModerationDecision;
  skip_reason: ModerationSkipReason | null;
  top_category: string | null;
  review_status: ModerationReviewStatus;
  /** What a person says the AI missed, on a check that passed */
  missed_category: string | null;
  handled_action: AiQueueOutcome | null;
  handled_by_id: string | null;
  handled_by_email: string | null;
  handled_at: string | null;
  text_at: string | null;
  created_at: string;
}

const SKIPPED: Record<ModerationSkipReason, NotCheckedWhy> = { disabled: 'off', budget: 'budget', error: 'error', empty: 'empty' };

/**
 * The rows of the newest check. All text of a video is checked as one, a long text in parts, and the parts carry when that
 * text was written: whatever an older text said is over once a newer one was checked.
 */
function newestCheck(rows: SignalRow[]): SignalRow[] {
  const newest = rows[0]!;
  if (newest.text_at) return rows.filter((r) => r.text_at === newest.text_at);
  return rows.filter((r) => !r.text_at && Date.parse(newest.created_at) - Date.parse(r.created_at) <= ONE_CHECK_MS);
}

async function textCheck(env: ReviewEnv, videoId: string, config: Pick<AiModerationConfig, 'enabled' | 'extensionsEnabled' | 'policies'>): Promise<VideoTextCheck> {
  const { results } = await env.REPORTS_DB.prepare(
    `SELECT id, decision, skip_reason, top_category, review_status, handled_action, handled_by_id, handled_by_email, handled_at, missed_category, text_at, created_at
     FROM moderation_signals WHERE subject_type = 'video' AND subject_id = ? ORDER BY COALESCE(text_at, created_at) DESC, created_at DESC, id LIMIT 20`,
  )
    .bind(videoId)
    .all<SignalRow>();
  const rows = results ?? [];
  const none = { why: null, at: null, category: null, waiting: false, handled: null, signalId: null, ...nobody };
  const newest = rows[0];
  if (!newest) return { ...none, state: 'not_checked', why: aiModerationState(config) === 'off' ? 'off' : 'before' };
  const latest = newestCheck(rows);
  const flagged = (r: SignalRow) => r.decision !== 'none' && r.decision !== 'skipped';
  // What still waits for a person comes first, whichever check it is from: it is in their queue. Then the newest check's strictest part
  const row = rows.find((r) => flagged(r) && r.review_status === 'pending' && !r.handled_at) ?? latest.find((r) => r.missed_category) ?? latest.find(flagged) ?? latest.find((r) => r.decision === 'skipped') ?? newest;
  const about = { ...none, at: row.created_at, signalId: row.id };
  const by = () => person(env, row.handled_by_id, row.handled_by_email);
  if (row.missed_category) return { ...about, state: 'flagged', category: row.missed_category, handled: 'missed', ...(await by()) };
  if (row.decision === 'none') return { ...about, state: 'passed' };
  if (row.decision === 'skipped') return { ...about, state: 'not_checked', why: SKIPPED[row.skip_reason ?? 'error'] };
  return {
    ...about,
    state: 'flagged',
    category: row.top_category,
    waiting: row.review_status === 'pending' && !row.handled_at,
    handled: row.handled_action,
    ...(row.handled_at ? await by() : {}),
  };
}

type MediaRow = Pick<ReviewRow, 'id' | 'status' | 'trigger' | 'route' | 'escalate' | 'hold_cause' | 'top_category' | 'created_at' | 'checked_at' | 'sla_due_at' | 'decided_at' | 'decided_by' | 'reason_code'>;

async function mediaCheck(env: ReviewEnv, reviewer: Reviewer, videoId: string, mode: VideoReviewMode): Promise<VideoMediaCheck> {
  const { results } = await env.REPORTS_DB.prepare(
    `SELECT id, status, trigger, route, ${escalatedReviewSql('r')} AS escalate, hold_cause, top_category, created_at, checked_at, sla_due_at, decided_at, decided_by, reason_code
     FROM content_reviews r WHERE subject_type = 'video' AND subject_id = ? ORDER BY created_at DESC, id LIMIT 20`,
  )
    .bind(videoId)
    .all<MediaRow>();
  // A check of the text alone counts only while it holds the video or a person decided on it; of an edited
  // text, only these causes hold a video
  const holds = (r: MediaRow) => ['in_review', 'appealed', 'rejected'].includes(r.status) && (r.status !== 'in_review' || r.trigger !== 'metadata_edit' || !!r.escalate || r.hold_cause === 'nsfw' || r.hold_cause === 'escalation');
  const row = (results ?? []).find((r) => !PARTIAL_TRIGGERS.includes(r.trigger ?? '') || r.decided_at || holds(r));
  const none = { why: null, at: null, holdCause: null, categories: [], reasonCode: null, reviewId: null, ...nobody };
  if (!row) return { ...none, state: 'not_checked', why: mode === 'off' ? 'off' : 'before' };
  if (row.escalate && !isSeniorReviewer(reviewer.roles)) return { ...none, state: 'senior' };
  const about = { ...none, reviewId: row.id };
  if (row.decided_at && (row.status === 'approved' || row.status === 'rejected')) {
    return { ...about, state: row.status, at: row.decided_at, reasonCode: row.status === 'rejected' ? row.reason_code : null, ...(await person(env, row.decided_by)) };
  }
  if (!row.checked_at && row.status !== 'appealed') return { ...about, state: 'checking', at: row.created_at };
  if (row.route === 'approve' && row.status !== 'appealed') return { ...about, state: 'passed', at: row.checked_at };
  const found = await env.REPORTS_DB.prepare(`SELECT category FROM content_review_findings WHERE review_id IN ${reviewLineSql('?')} GROUP BY category ORDER BY MAX(score) DESC LIMIT 5`)
    .bind(row.id)
    .all<{ category: string }>();
  const categories = [...new Set([...(row.top_category ? [row.top_category] : []), ...(found.results ?? []).map((f) => f.category)])].slice(0, 5);
  const held = { ...about, at: row.checked_at ?? row.sla_due_at ?? row.created_at, holdCause: row.hold_cause, categories };
  if (row.hold_cause === 'check_failed' || row.hold_cause === 'budget') return { ...held, state: 'failed', why: row.hold_cause === 'budget' ? 'budget' : 'error', categories: [] };
  return { ...held, state: row.status === 'shadow' ? 'recorded' : 'held' };
}

export async function videoChecks(env: ReviewEnv, reviewer: Reviewer, videoId: string, on: { mode: VideoReviewMode; text: Pick<AiModerationConfig, 'enabled' | 'extensionsEnabled' | 'policies'> }): Promise<VideoChecks> {
  const hidden = await hiddenFrom(env.REPORTS_DB as unknown as D1Database, reviewer.roles, [{ type: 'video', id: videoId }]);
  // The answer for a video nobody knows, so the answer itself never says there is a takedown
  const id = isHiddenItem(hidden, 'video', videoId) ? '' : videoId;
  const [text, media] = await Promise.all([textCheck(env, id, on.text), mediaCheck(env, reviewer, id, on.mode)]);
  return { text, media };
}
