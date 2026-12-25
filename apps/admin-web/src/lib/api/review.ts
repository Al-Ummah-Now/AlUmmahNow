'use server';

/**
 * The video review queue (admin-api /api/review/*; docs/specs/VIDEO-REVIEW.md §6-7). The native
 * admin app calls the same API directly.
 */
import type { AiModerationState, ReviewChecksToday, ReviewQueueSort, ReviewQueueTab, VideoChecks, VideoReviewSettings } from '@al-ummah/shared-types';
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
}

export interface ReviewDetailView {
  review: ReviewRowView;
  findings: ReviewFindingView[];
  history: Array<{ id: string; status: string; decision: string | null; reason_code: string | null; decided_at: string | null; created_at: string; appeal_of: string | null }>;
  /** `playUrl`/`posterUrl`: a live stream's recording (VR9), signed by api-videos */
  subject: { id: string; title: string; description: string; tags: string[]; channelId?: string; ownerId?: string; duration?: number; currentStatus: string | null; playUrl?: string | null; posterUrl?: string | null; trackId?: string; track?: { language: string; label: string; kind: string } } | null;
  manifestKey: string | null;
}

export interface ReviewStatsView {
  open: Record<string, number>;
  oldestWaitingSince: string | null;
  queueMinutes: number | null;
  todayCostUsd: number;
  shadow14d: { checked: number; wouldHold: number; nsfw: number };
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

export async function listReviewQueue(tab: ReviewQueueTab, sort?: ReviewQueueSort, cursor?: string, limit?: number): Promise<{ items: ReviewRowView[]; nextCursor: string | null }> {
  const q = new URLSearchParams({ tab, ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}), ...(limit ? { limit: String(limit) } : {}) });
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

export async function updateReviewSettings(patch: Partial<VideoReviewSettings>): Promise<ActionResult<ReviewSettingsView>> {
  return toResult(() => fetchAdmin<ReviewSettingsView>('/api/review/settings', { method: 'PUT', body: JSON.stringify(patch) }));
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
