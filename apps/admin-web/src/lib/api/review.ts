'use server';

/**
 * The video review queue (admin-api /api/review/*; docs/specs/VIDEO-REVIEW.md §6-7). The native
 * admin app calls the same API directly.
 */
import type { AiModerationState, ReviewAccuracyView, ReviewReadiness, ReviewAnswerCounts, ReviewAnswerView, ReviewChecksToday, ReviewFlagAnswer, ReviewMissedView, ReviewQueueSort, ReviewQueueTab, VideoChecks, VideoReviewSettings } from '@al-ummah/shared-types';
import { readinessOf } from '@/lib/review-readiness';
import { reviewConflictOf, type ReviewConflict } from '@/lib/review-names';
import { AdminApiError, type ActionResult } from './errors';
import { fetchAdmin, toResult } from './request';

export interface ReviewRowView {
  id: string;
  subject_type: string;
  subject_id: string;
  channel_id: string | null;
  owner_id: string | null;
  status: string;
  mode: string;
  timing: string;
  trigger: string | null;
  route: string | null;
  risk: number | null;
  nsfw: number;
  escalate: number;
  hold_cause: string | null;
  top_category: string | null;
  findings_count: number;
  partial: number;
  created_at: string;
  checked_at: string | null;
  sla_due_at: string | null;
  assigned_to: string | null;
  decided_at: string | null;
  decided_by: string | null;
  decision: string | null;
  reason_code: string | null;
  note: string | null;
  undo_until: string | null;
  appeal_of: string | null;
  appeal_message: string | null;
  /** Pictures of the video that were looked at, and blank ones that were left out; null before they were counted */
  frames_checked?: number | null;
  frames_skipped?: number | null;
  // Absent from an admin-api before #1297 (both versions are up during a release)
  /** Goes up when the review changes: a decision sends the one it was made on */
  version?: number;
  /** Until when assigned_to holds the review */
  claim_expires_at?: string | null;
  assigned_to_me?: boolean;
  title?: string | null;
  title_en?: string | null;
  title_ar?: string | null;
  channel_name?: string | null;
  channel_name_en?: string | null;
  channel_name_ar?: string | null;
  assigned_to_name?: string | null;
  assigned_to_name_en?: string | null;
  assigned_to_name_ar?: string | null;
  decided_by_name?: string | null;
  decided_by_name_en?: string | null;
  decided_by_name_ar?: string | null;
}


/** A write on a review: refused with `conflict` when another reviewer has it or it changed (never an error to retry). */
export type ReviewResult = ActionResult<unknown> | { ok: false; status: 409; error: string; conflict: ReviewConflict };

export interface ReviewFindingView {
  id: string;
  source: string;
  category: string;
  score: number;
  at_ms: number | null;
  end_ms: number | null;
  media_key: string | null;
  text: string | null;
  quran_ref: string | null;
  model: string;
  rationale: string | null;
  /** Which part of a video's text the words are in: title, description or tags */
  field?: string | null;
  // Absent from an older admin-api, and empty on findings stored before they were kept
  /** The exact words it is about, inside `text`; at_ms and end_ms are then theirs */
  quote?: string | null;
  /** 1 = the time is an estimate */
  time_approx?: number | null;
  /** 1 = what the hold rests on */
  decisive?: number | null;
  answer?: ReviewAnswerView | null;
  /** An answer about another check's finding of the same kind at the same time: shown, never counted */
  earlier_answer?: ReviewAnswerView | null;
}

export interface ReviewDetailView {
  review: ReviewRowView;
  findings: ReviewFindingView[];
  /** The newest reviews of the same item, this one included; from `note` on, absent from an older admin-api */
  history: Array<{
    id: string; status: string; decision: string | null; reason_code: string | null; decided_at: string | null; created_at: string; appeal_of: string | null;
    decided_by?: string | null; decided_by_name?: string | null; decided_by_name_en?: string | null; decided_by_name_ar?: string | null;
    note?: string | null; checked_at?: string | null; route?: string | null; mode?: string | null;
  }>;
  /** Absent from an admin-api that takes no answers yet */
  answers?: ReviewAnswerCounts;
  missed?: ReviewMissedView[];
  /** Who looked at a passed item and found that nothing was missed */
  clean?: Pick<ReviewMissedView, 'answered_at' | 'answered_by_me' | 'answered_by_name' | 'answered_by_name_en' | 'answered_by_name_ar'> | null;
  /** `playUrl`/`posterUrl`: a live stream's recording (VR9), signed by api-videos. `pictures`: a post's; `edit`: its version that waits, not the one people see */
  subject: { id: string; title: string; description: string; tags: string[]; channelId?: string; ownerId?: string; duration?: number; currentStatus: string | null; playUrl?: string | null; posterUrl?: string | null; trackId?: string; track?: { language: string; label: string; kind: string }; pictures?: string[]; edit?: boolean } | null;
  manifestKey: string | null;
  /** Where to load each picture whose clear file is private; absent from an older admin-api */
  pictureFiles?: Record<string, string>;
}

export interface ReviewStatsView {
  open: Record<string, number>;
  oldestWaitingSince: string | null;
  queueMinutes: number | null;
  todayCostUsd: number;
  /** `noAnswer`: checks that failed or stopped at the budget, no part of `wouldHold`; absent from an older admin-api */
  shadow14d: { checked: number; wouldHold: number; noAnswer?: number; nsfw: number };
  // Absent from an older admin-api (both versions are up during a release)
  /** What the automatic checks did today */
  today?: ReviewChecksToday;
  /** What the check does now; always off where `allowedHere` is false */
  mode?: VideoReviewSettings['mode'];
  allowedHere?: boolean;
  /** AI moderation, which checks titles and descriptions on its own */
  textChecks?: AiModerationState;
}

export interface ReviewSettingsView {
  settings: VideoReviewSettings;
  effectiveMode: VideoReviewSettings['mode'];
  allowedHere: boolean;
}

export async function listReviewQueue(tab: ReviewQueueTab, sort?: ReviewQueueSort, cursor?: string, limit?: number, sample?: boolean): Promise<{ items: ReviewRowView[]; nextCursor: string | null }> {
  const q = new URLSearchParams({ tab, ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}), ...(limit ? { limit: String(limit) } : {}), ...(sample ? { sample: '1' } : {}) });
  return fetchAdmin(`/api/review/queue?${q}`);
}

/** What the checks said about one video: its title and description, and its picture and sound. */
export async function getVideoChecks(videoId: string): Promise<VideoChecks> {
  return fetchAdmin(`/api/review/video/${encodeURIComponent(videoId)}`);
}

export async function getReviewDetail(id: string): Promise<ReviewDetailView> {
  return fetchAdmin(`/api/review/${encodeURIComponent(id)}`);
}

export async function getReviewStats(): Promise<ReviewStatsView> {
  return fetchAdmin('/api/review/stats');
}

export async function getReviewSettings(): Promise<ReviewSettingsView> {
  return fetchAdmin('/api/review/settings');
}

/** `notReady`: holding was asked for before the answers show that the check is right often enough. Nothing was saved. */
export type ReviewSettingsResult = ActionResult<ReviewSettingsView> & { notReady?: ReviewReadiness };

/** `confirmNotReady`: the admin has seen what is missing and goes on (admin-api records it). */
export async function updateReviewSettings(patch: Partial<VideoReviewSettings>, confirmNotReady = false): Promise<ReviewSettingsResult> {
  const missing: { needs?: ReviewReadiness } = {};
  const result = await toResult(async () => {
    try {
      return await fetchAdmin<ReviewSettingsView>('/api/review/settings', { method: 'PUT', body: JSON.stringify({ ...patch, ...(confirmNotReady ? { confirmNotReady } : {}) }) });
    } catch (error) {
      if (error instanceof AdminApiError && error.code === 'not_ready') missing.needs = readinessOf(error.body);
      throw error;
    }
  });
  return missing.needs ? { ...result, notReady: missing.needs } : result;
}

/** How often the check is right by people's answers, the limits they suggest, and whether it may hold videos. Admins. */
export async function getReviewAccuracy(): Promise<ReviewAccuracyView> {
  return fetchAdmin('/api/review/accuracy');
}

/** The score a flag of this category has to reach; null: the general limits alone. `from`: the one that was shown. */
export async function setReviewLimit(category: string, limit: number | null, from: number | null): Promise<ActionResult<{ category: string; limit: number | null; previous: number | null }>> {
  return toResult(() => fetchAdmin('/api/review/limits', { method: 'PUT', body: JSON.stringify({ category, limit, from }) }));
}

async function reviewResult(run: () => Promise<unknown>): Promise<ReviewResult> {
  const refused: { by?: ReviewResult } = {};
  const result = await toResult(async () => {
    try {
      return await run();
    } catch (error) {
      const conflict = error instanceof AdminApiError ? reviewConflictOf(error.body) : null;
      if (!conflict) throw error;
      refused.by = { ok: false, status: 409, error: (error as AdminApiError).message, conflict };
      return null;
    }
  });
  return refused.by ?? result;
}

/** `version`: the review as the reviewer saw it. `locale`: the admin's UI language, used for the creator's email when they never picked one (#1279). */
export async function decideReview(id: string, decision: 'approve' | 'reject' | 'escalate' | 'undo', reasonCode?: string, note?: string, locale?: 'en' | 'ar', version?: number): Promise<ReviewResult> {
  return reviewResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/decision`, { method: 'POST', body: JSON.stringify({ decision, ...(reasonCode ? { reasonCode } : {}), ...(note ? { note } : {}), ...(locale ? { locale } : {}), ...(version ? { version } : {}) }) }));
}

/** Says that flags are right or wrong; null takes the answer back. `'all'`: every flag without an answer, and only those come back. */
export async function answerFlags(id: string, findings: string[] | 'all', answer: ReviewFlagAnswer | null, reason?: string): Promise<ActionResult<{ findings: Array<{ id: string; answer: ReviewFlagAnswer | null }>; answers: ReviewAnswerCounts }>> {
  return toResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/answers`, { method: 'PUT', body: JSON.stringify({ findings, answer, ...(reason ? { reason } : {}) }) }));
}

export interface ReviewsAnswered {
  reviews: Array<{ id: string; findings: string[]; answers: ReviewAnswerCounts }>;
  /** Left alone, each with why */
  skipped: Array<{ id: string; reason: string }>;
}

/** Answers every open flag of these reviews; null takes back the answers to `findings`, and only those. */
export async function answerReviews(reviews: string[], answer: ReviewFlagAnswer | null, findings?: string[]): Promise<ActionResult<ReviewsAnswered>> {
  return toResult(() => fetchAdmin('/api/review/answers', { method: 'PUT', body: JSON.stringify({ reviews, answer, ...(findings ? { findings } : {}) }) }));
}

/** Records, or with `missedId` changes, something the check did not find. */
export async function saveMissed(id: string, missed: { category: ReviewMissedView['category']; atMs: number | null; note?: string }, missedId?: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/missed${missedId ? `/${encodeURIComponent(missedId)}` : ''}`, { method: missedId ? 'PUT' : 'POST', body: JSON.stringify(missed) }));
}

/** "Nothing was missed" on something the check let through; false takes it back. */
export async function markReviewClean(id: string, clean: boolean): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/clean`, { method: 'PUT', body: JSON.stringify({ clean }) }));
}

export async function removeMissed(id: string, missedId: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/missed/${encodeURIComponent(missedId)}`, { method: 'DELETE' }));
}

export async function revealReviewItem(id: string, target: string): Promise<ActionResult<unknown>> {
  return toResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/reveal`, { method: 'POST', body: JSON.stringify({ target }) }));
}

export async function claimReview(id: string): Promise<ReviewResult> {
  return reviewResult(() => fetchAdmin(`/api/review/${encodeURIComponent(id)}/claim`, { method: 'POST', body: '{}' }));
}

export interface ChecksToRunAgain {
  runMax: number;
  /** Still checking long after it began, and held because the check gave no result */
  stopped: { items: ReviewRowView[]; more: boolean };
  failed: { items: ReviewRowView[]; more: boolean };
  /** Recorded by an older version of the check, with about what each will cost in USD, by review id. Absent from an older admin-api */
  older?: { items: ReviewRowView[]; more: boolean; estimates?: Record<string, number> };
}
export type CheckAgainResult = { id: string; queued: true } | { id: string; queued: false; why: string };

/** What could be checked again; changes nothing. */
export async function getChecksToRunAgain(): Promise<ActionResult<ChecksToRunAgain>> {
  return toResult(() => fetchAdmin<ChecksToRunAgain>('/api/review/check-again'));
}

export async function runChecksAgain(ids: string[]): Promise<ActionResult<{ results: CheckAgainResult[]; queued: number }>> {
  return toResult(() => fetchAdmin<{ results: CheckAgainResult[]; queued: number }>('/api/review/check-again', { method: 'POST', body: JSON.stringify({ ids }) }));
}

export async function getReviewAlerts(): Promise<{ alerts: boolean }> {
  return fetchAdmin('/api/review/alerts');
}

export async function setReviewAlerts(on: boolean): Promise<ActionResult<{ alerts: boolean }>> {
  return toResult(() => fetchAdmin<{ alerts: boolean }>('/api/review/alerts', { method: 'POST', body: JSON.stringify({ on }) }));
}
