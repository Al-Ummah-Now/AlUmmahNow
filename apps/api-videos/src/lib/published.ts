/**
 * `publishedAt`: when a video first became visible to everyone (public, not a draft, ready, not
 * removed). Set once, at the first write that makes it so, and never overwritten: making a video
 * private and public again keeps its first publish date (YouTube's "Published on"). The web's
 * "Published on …" tooltip and the newest-first order read it, falling back to `dateCreated`
 * (the upload) for videos from before it existed (scripts/backfill-published-at.ts fills those).
 *
 * An imported video keeps the date it first came out (`originalPublishedAt`, or YouTube's date in
 * `importedFrom`): that is its publish date once it is public, so lists follow the original order and
 * it is never news. A date a person gave it here (a schedule or a premiere) counts before that one.
 *
 * The scheduler sets it when it releases a scheduled video (apps/scheduler publisher.ts).
 */

import { isVideoPubliclyVisible } from '@al-ummah/shared-types';

export interface PublishableState {
  isPublic?: boolean | null;
  isDraft?: boolean | null;
  uploadStatus?: string | null;
  isDeleted?: boolean | null;
  isHidden?: boolean | null;
  scheduledPublishStatus?: string | null;
  markedForDeletion?: boolean | null;
  publishedAt?: string | null;
  /** When an imported video first came out elsewhere (VideoObject.originalPublishedAt) */
  originalPublishedAt?: string | null;
  importedFrom?: unknown;
  publishedViaSchedule?: boolean | null;
}

/** YouTube's first day: no original publish date is older. */
export const FIRST_ORIGINAL_DATE = Date.parse('2005-02-14T00:00:00.000Z');

/** The original publish date to use for a video, as ISO; null without a usable one (none, unreadable, too old, after `now`). */
export function originalPublishDate(video: PublishableState, now: string | number = Date.now()): string | null {
  const from = video.importedFrom as { platform?: unknown; publishedAt?: unknown } | null | undefined;
  const value = video.originalPublishedAt ?? (from?.platform === 'youtube' ? from.publishedAt : null);
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return time >= FIRST_ORIGINAL_DATE && time <= new Date(now).getTime() ? new Date(time).toISOString() : null;
}

/**
 * Records when an imported video first came out. It is the publish date at once when the video has been
 * public, else when it becomes public (markPublished). A date a person chose here stays: that of a
 * released schedule, or of a premiere (`premiered`: lib/live/premieres.ts premieredVideos).
 */
export function applyOriginalDate(video: PublishableState, date: string, premiered: boolean): void {
  video.originalPublishedAt = date;
  if (!premiered && !video.publishedViaSchedule && (video.publishedAt || isPublishedState(video))) video.publishedAt = date;
}

/**
 * Visible to everyone right now: the shared public listing rule (shared-types video-visibility.ts):
 * public, released (not a draft, not waiting for a schedule), ready (legacy records without a
 * status count) and not removed.
 */
export function isPublishedState(video: PublishableState): boolean {
  // Nulls (older records, partial patches) count as absent
  const fields = Object.fromEntries(Object.entries(video).filter(([, value]) => value !== null));
  return isVideoPubliclyVisible(fields);
}

/**
 * Sets `after.publishedAt` to `at` when this write publishes the video: it was not published before
 * (`before`) and is now, and has no publish date yet. Only the transition counts: an edit to a video
 * that was already public (from before publishedAt existed) does not stamp the edit's time; the
 * backfill gives those their date. An imported video gets its original date instead of `at`, unless a
 * person chose this moment (`chosen`: a premiere; or a released schedule). True when it set it.
 */
export function markPublished(before: PublishableState | null | undefined, after: PublishableState, at: string, chosen = false): boolean {
  if (after.publishedAt || !isPublishedState(after)) return false;
  if (before && isPublishedState(before)) return false;
  after.publishedAt = (chosen || after.publishedViaSchedule ? null : originalPublishDate(after, at)) ?? at;
  return true;
}
