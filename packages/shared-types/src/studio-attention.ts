/**
 * Studio Videos "Needs attention" (owner 2026-12-15): every video of a channel with a problem the
 * creator can act on, each with why. Read from the D1 ownership index, never a scan of the bucket:
 * - `attention` (content_ownership.attention): problems the video object itself shows, projected on
 *   every write of the object (search/ownership.ts projectOwnership);
 * - `attention_ext`: problems that live in other search-DB tables (a failed caption job, an open
 *   duplicate group), recomputed by triggers when those tables change (ATTENTION_EXT_SQL);
 * - stuck processing depends on the clock, not on a write: `processing_since` is projected and the
 *   query compares it with now - STUDIO_STUCK_AFTER_MS.
 */

import { hasOnlyPlaceholderTitles } from './title-suggestion';
import { studioVideoStatus } from './studio-status';

/** Why a video needs attention, in the order a row lists them (the most blocking first). */
export const STUDIO_ATTENTION_REASONS = [
  'failed',
  'not_approved',
  'stuck',
  'delivery',
  'caption_failed',
  'placeholder_title',
  'missing_thumbnail',
  'thumbnail_mismatch',
  'duplicate',
] as const;

export type StudioAttentionReason = (typeof STUDIO_ATTENTION_REASONS)[number];

/** One bit per reason; `stuck` has none (it is read from processing_since). */
export const ATTENTION_BITS = {
  failed: 1,
  not_approved: 2,
  placeholder_title: 4,
  missing_thumbnail: 8,
  thumbnail_mismatch: 16,
  delivery: 32,
  caption_failed: 64,
  duplicate: 128,
} as const satisfies Partial<Record<StudioAttentionReason, number>>;

/**
 * Processing longer than this is "stuck" for the creator: the R2 sweep re-queues a job queued for an
 * hour (r2-delivery STUCK_QUEUED_MS), and processing itself only gives up and fails a video after
 * 6 hours (processing/sync DEFAULT_STALL_AFTER_MS). Two hours shows the creator a video that is well
 * past a normal encode while there is still something to do (wait for the retry, or upload again).
 */
export const STUDIO_STUCK_AFTER_MS = 2 * 60 * 60 * 1000;

/** The status value Studio's Videos list and counts take for this view (it is not a video status). */
export const NEEDS_ATTENTION_STATUS = 'needs_attention' as const;

export interface AttentionVideo {
  title?: unknown;
  titleLocalized?: Record<string, string | undefined> | null;
  thumbnailUrl?: unknown;
  thumbnailPending?: unknown;
  thumbnailCheck?: { outcome?: unknown } | null;
  isHidden?: unknown;
  csamTakedown?: unknown;
  r2?: { status?: unknown; queuedAt?: unknown } | null;
  media?: { providers?: Record<string, { status?: unknown } | null | undefined> | null } | null;
  processingCheck?: { startedAt?: unknown } | null;
  dateCreated?: unknown;
  uploadStatus?: unknown;
  processingStatus?: unknown;
  scheduledPublishStatus?: unknown;
  isDraft?: unknown;
  premiereHold?: unknown;
  review?: { status?: unknown } | null;
  processingIssue?: { kind?: unknown } | null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The `attention` bits of a video object (all but caption_failed and duplicate, which are not on it). */
export function videoAttentionBits(video: AttentionVideo): number {
  const status = studioVideoStatus(video);
  let bits = 0;
  if (status === 'failed') bits |= ATTENTION_BITS.failed;
  // Removed by moderation (hidden): a CSAM takedown is never shown to the creator as a reason
  if (status === 'not_approved' || (video.isHidden === true && !video.csamTakedown)) bits |= ATTENTION_BITS.not_approved;
  const localized = video.titleLocalized && typeof video.titleLocalized === 'object' ? video.titleLocalized : null;
  const anyTitle = !!text(video.title) || Object.values(localized ?? {}).some((value) => !!text(value));
  if (!anyTitle || hasOnlyPlaceholderTitles(text(video.title), localized)) bits |= ATTENTION_BITS.placeholder_title;
  // Only once the video can have one: a processing or failed upload has no thumbnail yet
  if (status !== 'processing' && status !== 'failed' && !text(video.thumbnailUrl) && video.thumbnailPending !== true) bits |= ATTENTION_BITS.missing_thumbnail;
  if (video.thumbnailCheck?.outcome === 'flagged') bits |= ATTENTION_BITS.thumbnail_mismatch;
  // A copy that failed while the video still plays from another (a failed video already says failed)
  const providerFailed = Object.values(video.media?.providers ?? {}).some((provider) => provider?.status === 'failed');
  if (status !== 'failed' && status !== 'processing' && (video.r2?.status === 'failed' || providerFailed)) bits |= ATTENTION_BITS.delivery;
  return bits;
}

/** When the current processing attempt started (epoch ms), while the video is processing; else null. */
export function videoProcessingSince(video: AttentionVideo): number | null {
  if (studioVideoStatus(video) !== 'processing') return null;
  // An R2 retry restarts the clock; otherwise the processing check loop, else the upload itself
  for (const at of [video.r2?.queuedAt, video.processingCheck?.startedAt, video.dateCreated]) {
    const ms = typeof at === 'string' ? Date.parse(at) : typeof at === 'number' ? at : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** The reasons of one row, in STUDIO_ATTENTION_REASONS order. */
export function attentionReasons(row: { attention: number; attentionExt?: number; processingSince?: number | null }, now: number): StudioAttentionReason[] {
  const bits = (row.attention | (row.attentionExt ?? 0)) >>> 0;
  return STUDIO_ATTENTION_REASONS.filter((reason) => reason === 'stuck'
    ? row.processingSince != null && row.processingSince < now - STUDIO_STUCK_AFTER_MS
    : (bits & ATTENTION_BITS[reason]) !== 0);
}

/**
 * The `attention_ext` value of the content_ownership row being updated (bind nothing): a caption job
 * whose latest attempt for that kind and language failed (never the kids check's own: the creator did not
 * start it and can do nothing about it), and a duplicate group in the channel's
 * Studio scope with a pair nobody dismissed. The triggers of api-videos migrations
 * search/0164_studio_attention.sql and 0182_kids_checks.sql run it whenever caption_jobs or the duplicate tables change, so it
 * is never joined at read time (a test checks the migration carries this exact text).
 */
export const ATTENTION_EXT_SQL = `(
  (CASE WHEN EXISTS (
    SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL
      AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL
        AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at)
  ) THEN ${ATTENTION_BITS.caption_failed} ELSE 0 END)
  | (CASE WHEN EXISTS (
    SELECT 1 FROM duplicate_group_members me
      JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id
      JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id
    WHERE me.video_id = content_ownership.id
      AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL
        AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id)))
  ) THEN ${ATTENTION_BITS.duplicate} ELSE 0 END)
)`;
