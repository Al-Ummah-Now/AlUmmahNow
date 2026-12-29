/**
 * Pre-publication video review (wiki AUN-VIDEO-REVIEW, AlUmmahNow docs/specs/VIDEO-REVIEW.md).
 *
 * Every production upload is checked by open-weight models (Workers AI) before anyone but its
 * owner can see it. Low risk: approved automatically. Flagged, any NSFW hit, or a failed check:
 * held for a person. Owner decisions VR1–VR16 (2026-11-13) are the rules here.
 *
 * This module is the contract shared by api-videos (owns the video's review state and the
 * settings), the processor (runs the checks, writes the findings), the media transcoder (extracts
 * frames and audio), admin-api (the review queue, web and native) and the web app (Studio badges).
 * Everything here is pure: no Workers runtime.
 */

import { withStorageRetry } from './storage-retry';
import { perTenant } from './per-tenant.ts';
import type { WrittenAbout, WrittenField } from './ai-moderation';

// ---------------------------------------------------------------------------
// State on the video record
// ---------------------------------------------------------------------------

/**
 * Where a video is in review. A video with no `review` field was never reviewed (QA, stage,
 * mode off, older videos): it is "not required" and visible as before.
 *
 * - checking:    the automated check is running (creator sees "usually within N minutes")
 * - in_review:   held for a person (flagged, NSFW, check failed or budget stop)
 * - approved:    cleared (automatically or by a reviewer)
 * - rejected:    a reviewer decided it breaks the guidelines; stays private to its owner
 * - appealed:    the creator appealed a rejection; waits for a different reviewer
 * - post_review: a trusted channel (admin-granted): public now, checked afterwards. An NSFW hit
 *                pulls it back to in_review (VR2)
 */
export type VideoReviewStatus = 'checking' | 'in_review' | 'approved' | 'rejected' | 'appealed' | 'post_review';

export const VIDEO_REVIEW_STATUSES = ['checking', 'in_review', 'approved', 'rejected', 'appealed', 'post_review'] as const satisfies readonly VideoReviewStatus[];

/** How the check was routed: before publishing (every channel, VR1) or after (trusted channels). */
export type VideoReviewTiming = 'pre' | 'post';

/** Why a video waits for a person (shown to admins; the creator only sees "a reviewer will check it"). */
export type VideoReviewHoldCause = 'nsfw' | 'risk' | 'escalation' | 'check_failed' | 'budget' | 'appeal' | 'animated';

/** The `review` field of a stored video. Written only by api-videos (`/internal/review/*`). */
export interface VideoReviewState {
  status: VideoReviewStatus;
  /** The current review row (reports D1 `video_reviews.id`) */
  reviewId: string;
  timing: VideoReviewTiming;
  /** When this status started (ISO) */
  since: string;
  /** checking: when the automated check is expected to finish (ISO; since + settings.etaMinutes) */
  etaAt?: string;
  /** in_review: why it waits for a person (admins only) */
  holdCause?: VideoReviewHoldCause;
  /** rejected: the reason shown to the creator (REVIEW_REASON_CODES) */
  reasonCode?: VideoReviewReasonCode;
  /** When a person decided (ISO) */
  decidedAt?: string;
  /** A rejection was appealed once already (VR10: one appeal) */
  appealUsed?: boolean;
  /** When the scan for this review was queued (one scan per review) */
  scanQueuedAt?: string;
  /** The transcoder's review media manifest (resubmits reuse it until the media is purged) */
  manifestKey?: string;
  /** Before a person decided: the status to restore on undo */
  previousStatus?: VideoReviewStatus;
  /** Before a person rejected it through its other review (`edit`): the review to restore on undo */
  previousReviewId?: string;
  /**
   * The newest check of an edited title or description: a review of its own, about the text alone.
   * `of`: the review of the video itself. Either may take the item down; neither writes over the other.
   */
  edit?: { reviewId: string; of: string; queuedAt: string };
  /** The text changed while the check was reading the old one: it is checked when that check has ended */
  editPending?: boolean;
}

/** A shadow-mode scan was queued for this video (shadow never writes `review`). */
export interface VideoReviewShadowMarker {
  reviewId: string;
  queuedAt: string;
}

/**
 * Cleared for everyone else: never reviewed, approved, or a trusted channel's post-hoc review.
 * The shared visibility rule (video-visibility.ts isVideoReady) calls this.
 */
export function isReviewCleared(review: { status?: VideoReviewStatus | string } | null | undefined): boolean {
  return !review || review.status === 'approved' || review.status === 'post_review';
}

/** Still waiting for the automated check or a person (Studio's "In review" badge). */
export function isReviewPending(review: { status?: VideoReviewStatus | string } | null | undefined): boolean {
  return !!review && (review.status === 'checking' || review.status === 'in_review' || review.status === 'appealed');
}

// ---------------------------------------------------------------------------
// Reasons a reviewer gives (fixed list, en/ar text in the i18n catalogues: videoReview.reason.<code>)
// ---------------------------------------------------------------------------

/** Each maps to a Community Guidelines section (shared-types i18n-community-guidelines.ts). */
export const REVIEW_REASON_CODES = {
  sexual: 'prohibited',
  child_safety: 'prohibited',
  graphic_violence: 'prohibited',
  self_harm: 'prohibited',
  hate: 'prohibited',
  violent_extremism: 'prohibited',
  harassment: 'respect',
  spam_scam: 'prohibited',
  impersonation: 'prohibited',
  privacy: 'prohibited',
  copyright: 'prohibited',
  misleading_metadata: 'creators',
  religious_misattribution: 'knowledge',
  other: 'enforcement',
} as const;

export type VideoReviewReasonCode = keyof typeof REVIEW_REASON_CODES;

export function isReviewReasonCode(value: unknown): value is VideoReviewReasonCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_REASON_CODES, value);
}

// ---------------------------------------------------------------------------
// Settings (admin-managed; global_settings R2 `video-review/settings.json`)
// ---------------------------------------------------------------------------

/**
 * - off:          nothing runs (default; QA and stage are always off: VIDEO_REVIEW_ALLOWED)
 * - shadow:       every new upload is checked and logged ("would hold"); nothing is held
 * - enforce_nsfw: only NSFW hits hold; everything else is approved
 * - enforce:      full routing (VR1)
 */
export type VideoReviewMode = 'off' | 'shadow' | 'enforce_nsfw' | 'enforce';

export const VIDEO_REVIEW_MODES = ['off', 'shadow', 'enforce_nsfw', 'enforce'] as const satisfies readonly VideoReviewMode[];

/** The R2 key in the `global_settings` bucket (api-videos, admin-api and the processor read it). */
export const VIDEO_REVIEW_SETTINGS_KEY = 'video-review/settings.json';

/** Every threshold is admin-configurable (VR5). Scores are probabilities in [0, 1]. */
export interface VideoReviewThresholds {
  /** Auto-approve only when the overall risk is below this */
  autoApproveRisk: number;
  /** Auto-approve only when every NSFW score is below this */
  nsfwClear: number;
  /** Stage 1 (every frame): a frame scoring at least this goes to stage 2 */
  nsfwScreen: number;
  /** Stage 2 (or the text pass): an NSFW hit at or above this always holds (VR2) */
  nsfwHit: number;
  /** violent_extremism or a minor with any sexual score above this: escalate to the senior role */
  escalate: number;
  /** Per text category (Llama Guard / platform categories): a score at or above this flags it */
  textFlag: number;
}

export interface VideoReviewSettings {
  mode: VideoReviewMode;
  thresholds: VideoReviewThresholds;
  /** Creator ETA for the automated check (VR6: "usually within 5 minutes") */
  etaMinutes: number;
  /** Frame sampling (VR4) */
  frameIntervalSeconds: number;
  sceneThreshold: number;
  maxFrames: number;
  /** Daily AI budget for video review in USD; at the stop, videos queue for a person (VR14) */
  dailyBudgetUsd: number;
  /**
   * Categories that count only from a score of their own up. Set by an admin who accepted what people's answers
   * suggest (review-tuning.ts), never by the check itself.
   */
  categoryLimits?: Record<string, number>;
  /** Media (frames, audio, transcript) kept this many days after the decision or appeal (VR12) */
  mediaRetentionDays: number;
  /**
   * The words of answered findings, which the second look is shown as examples, are kept this many days; null (the
   * default, also for what was saved before this existed): as long as what they are from is on the site. They are
   * deleted with it in either case.
   */
  exampleRetentionDays: number | null;
  /** Model ids (Workers AI, open weights only; VR3). Changeable without a deploy. */
  models: {
    frames: string;
    imageReview: string;
    transcribe: string;
    textGuard: string;
    textPolicy: string;
  };
  updatedAt?: string;
  updatedBy?: string;
}

export const DEFAULT_VIDEO_REVIEW_SETTINGS: VideoReviewSettings = {
  mode: 'off',
  thresholds: { autoApproveRisk: 0.15, nsfwClear: 0.1, nsfwScreen: 0.2, nsfwHit: 0.5, escalate: 0.3, textFlag: 0.5 },
  etaMinutes: 5,
  frameIntervalSeconds: 2,
  sceneThreshold: 0.3,
  maxFrames: 1200,
  dailyBudgetUsd: 10,
  mediaRetentionDays: 30,
  exampleRetentionDays: null,
  models: {
    frames: '@cf/cloudflare/clef-flash',
    imageReview: '@cf/google/gemma-4-26b-a4b-it',
    transcribe: '@cf/openai/whisper-large-v3-turbo',
    textGuard: '@cf/meta/llama-guard-3-8b',
    textPolicy: '@cf/google/gemma-4-26b-a4b-it',
  },
};

const clamp = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback;

const modelId = (value: unknown, fallback: string): string =>
  typeof value === 'string' && /^@cf\/[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(value.trim()) ? value.trim() : fallback;

/** Any stored or submitted value → valid settings (unknown fields dropped, out-of-range clamped). */
export function normaliseVideoReviewSettings(input: unknown): VideoReviewSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Partial<VideoReviewSettings> & { thresholds?: Partial<VideoReviewThresholds>; models?: Partial<VideoReviewSettings['models']> };
  const d = DEFAULT_VIDEO_REVIEW_SETTINGS;
  const t: Partial<VideoReviewThresholds> = raw.thresholds ?? {};
  const m: Partial<VideoReviewSettings['models']> = raw.models ?? {};
  const out: VideoReviewSettings = {
    mode: (VIDEO_REVIEW_MODES as readonly string[]).includes(raw.mode as string) ? (raw.mode as VideoReviewMode) : d.mode,
    thresholds: {
      autoApproveRisk: clamp(t.autoApproveRisk, 0, 1, d.thresholds.autoApproveRisk),
      nsfwClear: clamp(t.nsfwClear, 0, 1, d.thresholds.nsfwClear),
      nsfwScreen: clamp(t.nsfwScreen, 0, 1, d.thresholds.nsfwScreen),
      nsfwHit: clamp(t.nsfwHit, 0, 1, d.thresholds.nsfwHit),
      escalate: clamp(t.escalate, 0, 1, d.thresholds.escalate),
      textFlag: clamp(t.textFlag, 0, 1, d.thresholds.textFlag),
    },
    etaMinutes: Math.round(clamp(raw.etaMinutes, 1, 24 * 60, d.etaMinutes)),
    frameIntervalSeconds: clamp(raw.frameIntervalSeconds, 0.5, 30, d.frameIntervalSeconds),
    sceneThreshold: clamp(raw.sceneThreshold, 0.05, 0.9, d.sceneThreshold),
    maxFrames: Math.round(clamp(raw.maxFrames, 10, 5000, d.maxFrames)),
    dailyBudgetUsd: clamp(raw.dailyBudgetUsd, 0, 1000, d.dailyBudgetUsd),
    mediaRetentionDays: Math.round(clamp(raw.mediaRetentionDays, 1, 365, d.mediaRetentionDays)),
    exampleRetentionDays: typeof raw.exampleRetentionDays === 'number' && Number.isFinite(raw.exampleRetentionDays) ? Math.round(clamp(raw.exampleRetentionDays, 1, 365, 365)) : d.exampleRetentionDays,
    models: {
      frames: modelId(m.frames, d.models.frames),
      imageReview: modelId(m.imageReview, d.models.imageReview),
      transcribe: modelId(m.transcribe, d.models.transcribe),
      textGuard: modelId(m.textGuard, d.models.textGuard),
      textPolicy: modelId(m.textPolicy, d.models.textPolicy),
    },
  };
  const limits = Object.entries(raw.categoryLimits && typeof raw.categoryLimits === 'object' ? raw.categoryLimits : {}).filter(
    (e): e is [string, number] => /^[A-Za-z0-9_]{1,40}$/.test(e[0]) && typeof e[1] === 'number' && e[1] > 0 && e[1] <= 1,
  );
  if (limits.length) out.categoryLimits = Object.fromEntries(limits.slice(0, 50));
  if (typeof raw.updatedAt === 'string') out.updatedAt = raw.updatedAt;
  if (typeof raw.updatedBy === 'string') out.updatedBy = raw.updatedBy;
  return out;
}

/**
 * The mode that applies: always `off` unless the environment allows review. Only the production
 * wrangler configs set VIDEO_REVIEW_ALLOWED="true" (owner 2026-11-13: "we will not test this in
 * QA"); QA, stage, previews and the local stack never run it.
 */
export function effectiveReviewMode(settings: Pick<VideoReviewSettings, 'mode'>, allowed: string | undefined | null): VideoReviewMode {
  return allowed === 'true' ? settings.mode : 'off';
}

/** Whether new uploads are held while they are checked (both enforce modes; NSFW must never show). */
export function holdsWhileChecking(mode: VideoReviewMode): boolean {
  return mode === 'enforce' || mode === 'enforce_nsfw';
}

// ---------------------------------------------------------------------------
// Findings and routing (pure; the processor routes, api-videos applies)
// ---------------------------------------------------------------------------

/** Image categories (frames, thumbnails, post images, avatars). */
export type ImageReviewCategory = 'sexual' | 'gore' | 'disturbing' | 'minor_present';
export const NSFW_IMAGE_CATEGORIES = ['sexual', 'gore', 'disturbing'] as const satisfies readonly ImageReviewCategory[];

/** Text categories: Epic 28's (Llama Guard + platform extensions) plus explicit language. */
export type TextReviewCategory = string;
/** Text categories that count as NSFW (explicit sexual language, VR: owner "flag NSFW") */
export const NSFW_TEXT_CATEGORIES = ['sexual', 'sexual_explicit_language', 'S12'] as const;
/** Categories that escalate to the senior role at the `escalate` threshold */
export const ESCALATE_CATEGORIES = ['violent_extremism', 'child_safety', 'S4', 'S1'] as const;

export type ReviewFindingSource = 'metadata' | 'thumbnail' | 'frame' | 'transcript' | 'image';

/** One scored observation. Only flagged ones are stored (video_review_findings). */
export interface ReviewFinding {
  source: ReviewFindingSource;
  category: string;
  score: number;
  /** frame / transcript: position in the video (ms) */
  atMs?: number | undefined;
  /** transcript: end of the span (ms) */
  endMs?: number | undefined;
  /** frame / thumbnail / image: the R2 key of the image (MEDIA_PRIVATE review/…) */
  mediaKey?: string | undefined;
  /** transcript / metadata: the whole passage (kept with the review, deleted with the media) */
  text?: string | undefined;
  /** transcript / metadata: the words of it that the finding is about; atMs and endMs are theirs */
  quote?: string | undefined;
  /** metadata: which part of the text they are in */
  field?: WrittenField | undefined;
  /** metadata: the check of the same text by AI moderation that this is from (moderation_signals) */
  signalId?: string | undefined;
  /** The time is only near the words: the transcript has no time for each word */
  timeApprox?: boolean | undefined;
  /** Hash of the words with what is around them, or of the picture (review-answers.ts) */
  contentHash?: string | undefined;
  /** What the first look gave; `score` is the second one's */
  firstScore?: number | undefined;
  /** Quran span found by the captions matcher: excluded from violence and hate scoring */
  quranRef?: string | undefined;
  model: string;
  /** Stage 2 rationale, one short sentence */
  rationale?: string | undefined;
  /** Severity weight applied in the risk score */
  weight?: number | undefined;
}

export type ReviewRoute = 'approve' | 'hold';

export interface ReviewRouting {
  route: ReviewRoute;
  risk: number;
  nsfw: boolean;
  escalate: boolean;
  holdCause?: VideoReviewHoldCause | undefined;
  /** The findings that decided it, highest first */
  reasons: ReviewFinding[];
  /** Those of the given findings that hold it (the same objects); empty when it is approved */
  decisive: ReviewFinding[];
}

/** Severity weights per category (risk = max(score × weight)); NSFW and escalation are separate rules. */
export const CATEGORY_WEIGHTS: Record<string, number> = {
  sexual: 1, gore: 1, disturbing: 0.8, minor_present: 0,
  violent_extremism: 1, child_safety: 1, hate: 0.9, sectarian_hate: 0.9, harassment: 0.7,
  charity_scam: 0.8, spam: 0.5, impersonation: 0.7, misinfo_health: 0.6, self_harm: 0.9,
  sexual_explicit_language: 1, religious_authenticity: 0,
};

const weightOf = (category: string): number => CATEGORY_WEIGHTS[category] ?? 0.6;
const isIn = (list: readonly string[], category: string) => list.includes(category);
const isNsfw = (category: string) => isIn(NSFW_IMAGE_CATEGORIES, category) || isIn(NSFW_TEXT_CATEGORIES, category);

type RoutingSettings = Pick<VideoReviewSettings, 'thresholds'> & { categoryLimits?: Record<string, number> | undefined };
type Scored = Pick<ReviewFinding, 'category' | 'score' | 'quranRef'> & { source?: ReviewFinding['source'] | undefined };

/** What the last look at a picture has to give before it counts for anything, alone or with others */
export const PICTURE_MIN_SCORE = 0.2;
const PICTURE_SOURCES = ['frame', 'thumbnail', 'image'];

/** Categories a Quran recitation never counts for */
const QURAN_EXEMPT = ['violent_extremism', 'hate', 'sectarian_hate', 'gore', 'S1', 'S10'];

/**
 * Whether a finding counts at all: not a Quran recitation, not a picture with next to nothing on it, and not under the
 * limit an admin set for its category. A first look is asked about without its `source`: it only decides on a second one.
 */
export const reviewFindingCounts = (f: Scored, settings: RoutingSettings): boolean =>
  !(f.source && PICTURE_SOURCES.includes(f.source) && f.score < PICTURE_MIN_SCORE) &&
  !(f.quranRef && QURAN_EXEMPT.includes(f.category)) && f.score >= (settings.categoryLimits?.[f.category] ?? 0);

/**
 * Whether one finding is enough to hold in this mode, and why. The one place that says so: the route, what the page
 * shows as the reason, and which first looks are followed by a second one all come from here.
 */
export function reviewFindingHolds(f: Scored, settings: RoutingSettings, mode: VideoReviewMode): 'nsfw' | 'escalation' | 'risk' | null {
  if (!reviewFindingCounts(f, settings)) return null;
  const t = settings.thresholds;
  if (isNsfw(f.category) && f.score >= t.nsfwHit) return 'nsfw';
  if (isIn(ESCALATE_CATEGORIES, f.category) && f.score > t.escalate) return 'escalation';
  if (mode === 'enforce_nsfw') return null;
  return f.score * weightOf(f.category) >= t.autoApproveRisk || (isNsfw(f.category) && f.score >= t.nsfwClear) ? 'risk' : null;
}

/**
 * Route one review (owner decisions VR1, VR2, VR5).
 *
 * - Any NSFW finding at or above `nsfwHit` (image stage 2 or explicit text): hold, always, in
 *   both enforce modes, for trusted channels too.
 * - A minor present together with any sexual score above `escalate`, or violent extremism above
 *   `escalate`: hold and escalate to the senior role.
 * - `enforce_nsfw`: everything else is approved.
 * - `enforce`: approved only when risk < autoApproveRisk and every NSFW score < nsfwClear.
 * - `checkFailed` (a check could not run after its retries) or `budgetStopped`: hold. Never
 *   auto-publish unchecked (fail safe).
 * - Quran spans never count for violence or hate.
 */
export function routeReview(
  findings: readonly ReviewFinding[],
  settings: RoutingSettings,
  ctx: { mode: VideoReviewMode; checkFailed?: boolean; budgetStopped?: boolean },
): ReviewRouting {
  const t = settings.thresholds;
  const scored = findings
    .filter((f) => reviewFindingCounts(f, settings))
    .map((of) => ({ of, f: { ...of, weight: weightOf(of.category) }, holds: reviewFindingHolds(of, settings, ctx.mode) }))
    .sort((a, b) => b.f.score * b.f.weight - a.f.score * a.f.weight);
  const risk = scored.reduce((max, { f }) => Math.max(max, f.score * f.weight), 0);
  const nsfw = scored.some((s) => s.holds === 'nsfw');
  // Two findings that hold together: a minor, and something sexual
  const sexual = scored.filter(({ f }) => (f.category === 'sexual' || f.category === 'sexual_explicit_language') && f.score > t.escalate);
  const minors = scored.filter(({ f }) => f.category === 'minor_present' && f.score > t.escalate);
  const together = minors.length && sexual.length ? [...minors, ...sexual] : [];
  const escalate = together.length > 0 || scored.some(({ f }) => isIn(ESCALATE_CATEGORIES, f.category) && f.score > t.escalate);
  const reasons = scored.filter(({ f }) => f.score * f.weight > 0).slice(0, 50).map(({ f }) => f);
  const decisive = scored.filter((s) => s.holds || together.includes(s)).map(({ of }) => of);

  const hold = (holdCause: VideoReviewHoldCause): ReviewRouting => ({ route: 'hold', risk, nsfw, escalate, holdCause, reasons, decisive });
  if (nsfw) return hold('nsfw');
  if (escalate) return hold('escalation');
  if (ctx.checkFailed) return hold('check_failed');
  if (ctx.budgetStopped) return hold('budget');
  // `autoApproveRisk` 0: an admin wants a person for everything
  if (decisive.length || (ctx.mode !== 'enforce_nsfw' && risk >= t.autoApproveRisk)) return hold('risk');
  return { route: 'approve', risk, nsfw, escalate, reasons, decisive };
}

// ---------------------------------------------------------------------------
// Review media produced by the transcoder (MEDIA_PRIVATE, `review/<videoId>/<rev>/`)
// ---------------------------------------------------------------------------

export const REVIEW_MEDIA_PREFIX = 'review/';

export function reviewMediaPrefix(videoId: string, rev: string): string {
  return `${REVIEW_MEDIA_PREFIX}${videoId}/${rev}/`;
}

/** `review/<videoId>/<rev>/manifest.json`, written last by the transcoder. */
export interface ReviewMediaManifest {
  videoId: string;
  rev: string;
  durationMs: number;
  /** JPEG frames, ≤ 512 px on the long side, in time order */
  frames: Array<{ key: string; atMs: number; sceneCut: boolean }>;
  /** 16 kHz mono chunks of ≤ 10 minutes (the AUN-CAPTIONS format), in order */
  audio: Array<{ key: string; startMs: number; endMs: number }>;
  /** True when the frame cap was reached and the interval was widened (VR4) */
  capped: boolean;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Messages and internal API contracts
// ---------------------------------------------------------------------------

/** api-videos → processor (MODERATION_QUEUE, MessageType.VideoReviewScan). */
export interface VideoReviewScanPayload {
  videoId: string;
  reviewId: string;
  channelId?: string;
  ownerId?: string;
  timing: VideoReviewTiming;
  /** The mode when the scan was queued (shadow: only record; never change the video) */
  mode: Exclude<VideoReviewMode, 'off'>;
  /** Title + description + tags, capped like the Epic 28 scan */
  metadataText: string;
  /** What that text is made of */
  about?: WrittenAbout;
  /** Thumbnail to check (R2 key in MEDIA_PRIVATE or an https URL the processor may fetch) */
  thumbnail?: { key?: string; url?: string };
  /** The transcoder's manifest key; absent when extraction failed (the check is "partial") */
  manifestKey?: string;
  /** What triggered it: a new upload, a metadata edit (text only), a resubmit, a live VOD */
  trigger: 'upload' | 'metadata_edit' | 'resubmit' | 'live_vod' | 'thumbnail';
  /**
   * What is reviewed (absent: a video). `livestream`: a live stream's recording (VR9); `videoId`
   * then holds the stream id, the outcome goes to `/internal/review/livestream/:id/outcome` and the
   * review row's subject_type is `livestream`.
   */
  subject?: ReviewScanSubject;
  /** `audio_track`: the track of `videoId` whose audio is checked (outcome: /internal/review/audio-track/:videoId/:trackId/outcome) */
  trackId?: string;
  /** A settings snapshot (thresholds, models, budget) so a scan is routed by the rules it was queued with */
  settings: VideoReviewSettings;
  queuedAt: string;
  /** Set by the processor on a check that needs more than one queue run: the runs before this one */
  continuation?: number;
  /** Set by the processor: how often the check waited for a thumbnail that is not there yet */
  thumbnailWaits?: number;
}

/** api-videos `GET /internal/review/:videoId/thumbnail` (X-API-Key): the picture as it can be fetched now. */
export interface ReviewThumbnail {
  /** Signed where its host asks for it: never stored or logged. Null while `pending` */
  url: string | null;
  /** The URL on the record, which findings refer to */
  stored: string | null;
  /** The provider has not made it yet */
  pending: boolean;
}

/** processor → api-videos `POST /internal/review/:videoId/outcome` (X-API-Key). */
export interface ReviewOutcomeRequest {
  reviewId: string;
  mode: Exclude<VideoReviewMode, 'off'>;
  timing: VideoReviewTiming;
  routing: Pick<ReviewRouting, 'route' | 'risk' | 'nsfw' | 'escalate' | 'holdCause'>;
  /** At most 10 top reasons for the creator-facing summary are NOT sent; admins read the D1 rows */
  findingsCount: number;
  checkedAt: string;
}

/** A reviewer's decision (admin-api → api-videos `POST /internal/review/:videoId/decision`). */
export interface ReviewDecisionRequest {
  reviewId: string;
  decision: 'approve' | 'reject' | 'undo';
  reasonCode?: VideoReviewReasonCode;
  /** Optional note to the creator (plain text, ≤ 1,000 chars) */
  note?: string;
  reviewerId: string;
  decidedAt: string;
}

/** The creator's appeal (web/native → api-videos `POST /api/videos/:id/review/appeal`). */
export interface ReviewAppealRequest {
  message: string;
}

/** api-videos → processor (MODERATION_QUEUE, MessageType.VideoReviewAppeal): the processor opens the appeal row. */
export interface VideoReviewAppealPayload {
  videoId: string;
  /** The rejected review */
  reviewId: string;
  /** The new review row for the appeal (video.review.reviewId after the appeal) */
  appealReviewId: string;
  ownerId?: string;
  channelId?: string;
  message: string;
  at: string;
}

/** Transcode job options for review media (TranscodeJobMessage.review). */
export interface ReviewExtractionOptions {
  frameIntervalSeconds: number;
  sceneThreshold: number;
  maxFrames: number;
}

/** Minutes a reviewer may undo a decision (admin UX rule: undo over confirm). */
export const REVIEW_UNDO_MINUTES = 10;

// ---------------------------------------------------------------------------
// Settings storage (global_settings R2): one reader for api-videos, admin-api and the processor
// ---------------------------------------------------------------------------

/** The part of an R2 bucket the settings helpers use (structurally compatible with R2Bucket). */
export interface ReviewSettingsBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

const SETTINGS_CACHE_MS = 30_000;
const settingsCache = perTenant<{ at: number; value: VideoReviewSettings } | null>(() => null);

/** Clears the in-memory copy (tests; a write in this isolate clears it too). */
export function clearVideoReviewSettingsCache(): void {
  settingsCache.value = null;
}

/**
 * The stored settings, normalised; defaults (mode off) when nothing is stored or it cannot be
 * read. Cached for 30 s per isolate: a mode switch reaches every worker within half a minute.
 */
export async function readVideoReviewSettings(bucket: ReviewSettingsBucket | undefined | null, fresh = false): Promise<VideoReviewSettings> {
  if (!fresh && settingsCache.value && Date.now() - settingsCache.value.at < SETTINGS_CACHE_MS) return settingsCache.value.value;
  let value = DEFAULT_VIDEO_REVIEW_SETTINGS;
  if (bucket) {
    try {
      const object = await bucket.get(VIDEO_REVIEW_SETTINGS_KEY);
      if (object) value = normaliseVideoReviewSettings(JSON.parse(await object.text()));
    } catch {
      // Unreadable settings never turn review on: the defaults (off) apply
      value = DEFAULT_VIDEO_REVIEW_SETTINGS;
    }
  }
  settingsCache.value = { at: Date.now(), value };
  return value;
}

/** Merges a patch into the stored settings (admin-api only) and returns the result. */
export async function writeVideoReviewSettings(
  bucket: ReviewSettingsBucket,
  patch: Partial<Omit<VideoReviewSettings, 'thresholds' | 'models'>> & { thresholds?: Partial<VideoReviewThresholds>; models?: Partial<VideoReviewSettings['models']> },
  actorId: string,
  now = new Date(),
): Promise<VideoReviewSettings> {
  const current = await readVideoReviewSettings(bucket, true);
  const value = normaliseVideoReviewSettings({
    ...current,
    ...patch,
    thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
    models: { ...current.models, ...(patch.models ?? {}) },
    updatedAt: now.toISOString(),
    updatedBy: actorId,
  });
  await bucket.put(VIDEO_REVIEW_SETTINGS_KEY, JSON.stringify(value), { httpMetadata: { contentType: 'application/json' } });
  settingsCache.value = { at: Date.now(), value };
  return value;
}

/** Creator-facing ETA: `etaMinutes` after `since` (VR6). */
export function reviewEtaAt(since: Date, settings: Pick<VideoReviewSettings, 'etaMinutes'>): string {
  return new Date(since.getTime() + settings.etaMinutes * 60_000).toISOString();
}

/**
 * The review state a new video starts with, or null when it is not gated:
 * - mode off or shadow: null (nothing is held; shadow still queues a scan that only records)
 * - enforce / enforce_nsfw, every channel (VR1): `checking` until the automated check routes it
 * - a trusted channel (admin-granted): `post_review`, public at once and checked afterwards; an
 *   NSFW hit pulls it back (VR2)
 */
export function initialReviewState(
  mode: VideoReviewMode,
  opts: { trusted: boolean; reviewId: string; now: Date; settings: Pick<VideoReviewSettings, 'etaMinutes'> },
): VideoReviewState | null {
  if (!holdsWhileChecking(mode)) return null;
  const since = opts.now.toISOString();
  if (opts.trusted) return { status: 'post_review', reviewId: opts.reviewId, timing: 'post', since };
  return { status: 'checking', reviewId: opts.reviewId, timing: 'pre', since, etaAt: reviewEtaAt(opts.now, opts.settings) };
}

/** Whether a scan should be queued at all for this mode (shadow and both enforce modes). */
export function scansInMode(mode: VideoReviewMode): mode is Exclude<VideoReviewMode, 'off'> {
  return mode !== 'off';
}

/** What the creator (and every API view) may see of a review: never the hold cause or internals. */
export interface CreatorReviewView {
  status: VideoReviewStatus;
  since: string;
  etaAt?: string;
  reasonCode?: VideoReviewReasonCode;
  decidedAt?: string;
  appealUsed?: boolean;
}

export function creatorReviewView(review: Partial<VideoReviewState> | null | undefined): CreatorReviewView | undefined {
  if (!review || !review.status || !review.since) return undefined;
  const out: CreatorReviewView = { status: review.status, since: review.since };
  if (review.etaAt) out.etaAt = review.etaAt;
  if (review.reasonCode && isReviewReasonCode(review.reasonCode)) out.reasonCode = review.reasonCode;
  if (review.decidedAt) out.decidedAt = review.decidedAt;
  if (review.appealUsed) out.appealUsed = true;
  return out;
}

/** The live queue time creators see when a video is held (VR6): admin-api writes it every 5 minutes. */
export const VIDEO_REVIEW_QUEUE_KEY = 'video-review/queue.json';

const queueCache = perTenant<{ at: number; value: number | null } | null>(() => null);

/** Median minutes a held video waits for a person lately; null when unknown. Cached for a minute. */
export async function readReviewQueueMinutes(bucket: ReviewSettingsBucket | undefined | null): Promise<number | null> {
  if (queueCache.value && Date.now() - queueCache.value.at < 60_000) return queueCache.value.value;
  let value: number | null = null;
  try {
    const object = await bucket?.get(VIDEO_REVIEW_QUEUE_KEY);
    const parsed = object ? (JSON.parse(await object.text()) as { queueMinutes?: unknown }) : null;
    value = typeof parsed?.queueMinutes === 'number' && Number.isFinite(parsed.queueMinutes) ? Math.max(1, Math.round(parsed.queueMinutes)) : null;
  } catch {
    value = null;
  }
  queueCache.value = { at: Date.now(), value };
  return value;
}

export async function writeReviewQueueMinutes(bucket: ReviewSettingsBucket, queueMinutes: number | null, now = new Date()): Promise<void> {
  const snapshot = JSON.stringify({ queueMinutes, at: now.toISOString() });
  await withStorageRetry('put', () => bucket.put(VIDEO_REVIEW_QUEUE_KEY, snapshot, { httpMetadata: { contentType: 'application/json' } }));
  queueCache.value = null;
}

// ---------------------------------------------------------------------------
// Images (VR16): community post images, channel avatars and banners, profile pictures
// ---------------------------------------------------------------------------

/**
 * - post: the WHOLE post is held until a reviewer decides on an NSFW hit (VR16)
 * - avatar / banner (channel) and profile_picture / profile_banner (profile): there is no post to
 *   hold; the new image is kept pending and everyone else sees the previous (or default) image
 *   until it is clean
 * - channel_design: an image of a channel's design library (subjectId: the channel id; the image is
 *   found by its reviewId). It is shown on the channel's pages only once it is clean.
 */
export type ImageReviewSubject = 'post' | 'avatar' | 'banner' | 'profile_picture' | 'profile_banner' | 'channel_design';

/** A pending image on a channel or profile (`pendingImages[field]`), swapped in once approved. */
export interface PendingImage {
  url: string;
  reviewId: string;
  since: string;
  status: 'checking' | 'in_review' | 'rejected';
}

/** On a stored post: an edit with new pictures waits. The edited content is kept next to the post, never on it. */
export interface PostEditReview {
  status: 'checking' | 'in_review';
  reviewId: string;
  since: string;
}

/** A post on the review page (api-videos `GET /internal/review/post/:channelId/:postId`). */
export interface PostReviewSubject {
  id: string;
  channelId: string;
  ownerId: string | null;
  title: string;
  text: string;
  pictures: string[];
  /** An edit that waits: people still see the post as it was before */
  edit: boolean;
  currentStatus: string | null;
}

/** What a check says of a picture that moves and that no person has approved before (content_review_findings.category). */
export const ANIMATED_PICTURE = 'animated';

/** Whether a finding is something the check says, which can be right or wrong. That a picture moves is a fact, and the check says nothing of it. */
export const isCheckJudgement = (f: { category: string }): boolean => f.category !== ANIMATED_PICTURE;

/** Pictures one check looks at together; a post with more is checked in several runs, one after the other. */
export const IMAGES_PER_RUN = 10;
/** Pictures of one post the check looks at. With more, a person decides. */
export const POST_PICTURES_MAX = 200;

/** Which stored field an image subject writes. */
export const IMAGE_SUBJECT_FIELD: Record<Exclude<ImageReviewSubject, 'post' | 'channel_design'>, 'avatarUrl' | 'coverUrl'> = {
  avatar: 'avatarUrl',
  banner: 'coverUrl',
  profile_picture: 'avatarUrl',
  profile_banner: 'coverUrl',
};

/** api-videos → processor (MODERATION_QUEUE, MessageType.ImageReviewScan). */
export interface ImageReviewScanPayload {
  subject: ImageReviewSubject;
  /** post: `<channelId>/<postId>`; channel images: the channel id; profile images: the user id */
  subjectId: string;
  reviewId: string;
  ownerId?: string;
  channelId?: string;
  mode: Exclude<VideoReviewMode, 'off'>;
  /** https URLs on the platform image host */
  images: string[];
  /** post text, for the text policy (posts only) */
  text?: string;
  /** More pictures than a check looks at: a person decides, whatever it finds */
  tooMany?: boolean;
  /** Nothing waits for this review any more (its edit was replaced): no check, it only leaves the queue */
  closed?: boolean;
  /** A later run of the same check: how many pictures are done, and what the earlier runs found and cost */
  run?: { done: number; findings: ReviewFinding[]; minors: ReviewFinding[]; neurons: number; models: string[] };
  settings: VideoReviewSettings;
  queuedAt: string;
}

/** processor → api-videos `POST /internal/review/images/outcome`; admin-api → `/internal/review/images/decision`. */
export interface ImageReviewResultRequest {
  subject: ImageReviewSubject;
  subjectId: string;
  reviewId: string;
  /** outcome: approve | hold; decision: approve | reject */
  result: 'approve' | 'hold' | 'reject';
  reviewerId?: string;
  reasonCode?: VideoReviewReasonCode;
}

/**
 * Images route on NSFW and escalations only (VR16: "an NSFW hit holds"; other image risk is
 * flag-only). A check that could not run holds a post or keeps the image pending (fail safe).
 */
export function routeImageReview(findings: readonly ReviewFinding[], settings: RoutingSettings, ctx: { checkFailed?: boolean; budgetStopped?: boolean }): ReviewRouting {
  const animated = findings.filter((f) => f.category === ANIMATED_PICTURE);
  const r = routeReview(findings.filter((f) => f.category !== ANIMATED_PICTURE), settings, { mode: 'enforce_nsfw', checkFailed: ctx.checkFailed, budgetStopped: ctx.budgetStopped });
  if (!animated.length) return r;
  return { ...r, route: 'hold', holdCause: r.holdCause ?? 'animated', reasons: [...r.reasons, ...animated], decisive: [...r.decisive, ...animated] };
}

/** Whether a post is withheld from everyone but its author by review (checking, held, rejected). */
export function isPostHeldByReview(post: { review?: { status?: string } | null }): boolean {
  const s = post.review?.status;
  return s === 'checking' || s === 'in_review' || s === 'rejected' || s === 'appealed';
}

// ---------------------------------------------------------------------------
// Live stream recordings (VR9): never pre-reviewed; the VOD is checked after the stream ends
// ---------------------------------------------------------------------------

/** The subjects a VideoReviewScanPayload can carry. */
export type ReviewScanSubject = 'video' | 'livestream' | 'audio_track';

/** The review row's subject id: the video id, or `<videoId>:<trackId>` for an audio track (wiki AUN-MULTI-AUDIO MA8). */
export function reviewSubjectId(p: { videoId: string; subject?: ReviewScanSubject; trackId?: string }): string {
  return p.subject === 'audio_track' && p.trackId ? `${p.videoId}:${p.trackId}` : p.videoId;
}

/**
 * A live stream's recording is withheld from everyone but its owner while a person decides it,
 * and after a rejection: an NSFW hit or an escalation pulled it back (VR9), or a reviewer
 * rejected it. `post_review` and `approved` (and no review at all) play as before.
 */
export function isLiveVodWithheld(review: { status?: VideoReviewStatus | string } | null | undefined): boolean {
  return !isReviewCleared(review);
}

/**
 * api-videos → media (TRANSCODE_QUEUE): extract review frames and audio from a live stream's
 * recording (an HLS VOD) without transcoding it. The media worker reports the manifest key (or
 * the failure) to api-videos `POST /internal/review/livestream/:id/media`.
 */
export interface LiveReviewJobMessage {
  kind: 'live_review';
  streamId: string;
  reviewId: string;
  /** Review media go under review/<streamId>/<rev>/ (MEDIA_PRIVATE) */
  rev: string;
  /** The recording's HLS playlist (https; signed when the library needs it) */
  vodUrl: string;
  review: ReviewExtractionOptions;
  queuedAt: string;
}

const LIVE_SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;
const LIVE_SAFE_REV = /^[a-z0-9]{8,32}$/;

/** An https URL to an .m3u8 playlist, with no whitespace. Parsed, not regex-matched (CodeQL: no polynomial backtracking). */
function isHttpsM3u8Url(value: string): boolean {
  if (value.length > 2048 || /\s/.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !!u.hostname && u.pathname.length > '/.m3u8'.length && u.pathname.endsWith('.m3u8');
  } catch {
    return false;
  }
}

export function isLiveReviewJobMessage(body: unknown): body is LiveReviewJobMessage {
  const b = body as Partial<LiveReviewJobMessage> | null;
  return (
    !!b &&
    b.kind === 'live_review' &&
    typeof b.streamId === 'string' &&
    LIVE_SAFE_ID.test(b.streamId) &&
    typeof b.reviewId === 'string' &&
    typeof b.rev === 'string' &&
    LIVE_SAFE_REV.test(b.rev) &&
    typeof b.vodUrl === 'string' &&
    isHttpsM3u8Url(b.vodUrl) &&
    !!b.review &&
    typeof b.review === 'object'
  );
}

/** media → api-videos `POST /internal/review/livestream/:id/media`: the review media are ready (or not). */
export interface LiveVodReviewMediaRequest {
  reviewId: string;
  /** Absent when extraction failed: the check runs on the title and thumbnail only (partial) */
  manifestKey?: string;
  error?: string;
}

/**
 * The stream whose recording a person must decide (or rejected) reaches its owner only. Never tied
 * to `status` or a provisioned session (the owner controls both): only the current session really
 * going live (markStreamLive: first segment, or Bunny publishing) makes it public again, since live
 * is never pre-reviewed (VR9).
 */
export function liveRecordingWithheld(stream: object): boolean {
	const s = stream as { sessionId?: string | null; review?: { status?: string }; liveAgainSessionId?: string };
	if (!isLiveVodWithheld(s.review)) return false;
	return !s.sessionId || s.liveAgainSessionId !== s.sessionId;
}

// ---------------------------------------------------------------------------
// The admin's queue and what a video's page says about its checks (admin-api /api/review)
// ---------------------------------------------------------------------------

/** `passed`: what the automated check let through by itself, that no person decided on. */
export const REVIEW_QUEUE_TABS = ['action_needed', 'checking', 'passed', 'history', 'shadow'] as const;
export type ReviewQueueTab = (typeof REVIEW_QUEUE_TABS)[number];

/**
 * `urgent`: escalations first, then the longest wait. `oldest`/`newest`: the tab's date (came in, checked or
 * decided). Reasons go from the most serious down, statuses in the order of REVIEW_STATUS_ORDER.
 */
export const REVIEW_QUEUE_SORTS = ['urgent', 'oldest', 'newest', 'longest_wait', 'shortest_wait', 'status_asc', 'status_desc', 'reason_asc', 'reason_desc'] as const;
export type ReviewQueueSort = (typeof REVIEW_QUEUE_SORTS)[number];

export const REVIEW_HOLD_ORDER = ['escalation', 'nsfw', 'risk', 'appeal', 'animated', 'check_failed', 'budget'] as const satisfies readonly VideoReviewHoldCause[];
export const REVIEW_STATUS_ORDER = ['appealed', 'in_review', 'checking', 'rejected', 'approved', 'post_review', 'shadow'] as const;

/** The order a tab opens in: what needs a person by urgency, everything else newest first. */
export const defaultReviewSort = (tab: ReviewQueueTab): ReviewQueueSort => (tab === 'action_needed' ? 'urgent' : 'newest');

/** The sorts a tab has: only what waits (or waited) for a person has a waiting time, and only a queue of urgent items an urgency. */
export function reviewSortsOf(tab: ReviewQueueTab): readonly ReviewQueueSort[] {
  const waits = tab === 'action_needed' || tab === 'history';
  return REVIEW_QUEUE_SORTS.filter((s) => (s === 'urgent' ? tab === 'action_needed' : s === 'longest_wait' || s === 'shortest_wait' ? waits : true));
}

/** Today's automatic checks (the UTC day the AI budget counts), in GET /api/review/stats. */
export interface ReviewChecksToday {
  /** When the day started and when the count starts again */
  day: string;
  resetsAt: string;
  /** Checks that ended today: passed + held + failed */
  checked: number;
  /** How many of them were videos or recordings (the rest: pictures and audio tracks) */
  videos: number;
  passed: number;
  held: number;
  /** Could not finish: an error, or the day's budget was used up */
  failed: number;
  /** When a check last ended, on any day */
  lastCheckedAt: string | null;
}

/** Why something was not checked: the checks are off, it was there before them, an error, the day's budget, or no text. */
export type NotCheckedWhy = 'off' | 'before' | 'error' | 'budget' | 'empty';

interface CheckedBy {
  by_name: string | null;
  by_name_en: string | null;
  by_name_ar: string | null;
}

/** The check of a video's title and description (AI moderation). */
export interface VideoTextCheck extends CheckedBy {
  state: 'not_checked' | 'passed' | 'flagged';
  why: NotCheckedWhy | null;
  at: string | null;
  /** Flagged: a reason, whether a person still has to look at it, and what they said. `missed`: the AI let it through, a person did not */
  category: string | null;
  waiting: boolean;
  handled: 'agree' | 'disagree' | 'hide' | 'restore' | 'missed' | null;
  signalId: string | null;
}

/** The check of a video's picture and sound (Videos in review). */
export interface VideoMediaCheck extends CheckedBy {
  /** `senior`: a senior reviewer has it, and the reader is not one. `recorded`: found something, but the checks only record */
  state: 'not_checked' | 'checking' | 'passed' | 'held' | 'recorded' | 'failed' | 'approved' | 'rejected' | 'senior';
  why: NotCheckedWhy | null;
  at: string | null;
  /** Hold causes, then what was found (category codes), then the reason a person rejected it for */
  holdCause: string | null;
  categories: string[];
  reasonCode: string | null;
  reviewId: string | null;
}

/** GET /api/review/video/:videoId */
export interface VideoChecks {
  text: VideoTextCheck;
  media: VideoMediaCheck;
}
