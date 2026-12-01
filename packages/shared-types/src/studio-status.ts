/**
 * The one status a video has in Studio's Videos tab (docs/specs/CREATOR-STUDIO.md §4.4.1).
 * No imports: release scripts load this file with plain Node.
 */

export type StudioVideoStatus = 'published' | 'scheduled' | 'drafts' | 'processing' | 'in_review' | 'not_approved' | 'failed';

export const STUDIO_VIDEO_STATUSES: readonly StudioVideoStatus[] = ['published', 'scheduled', 'drafts', 'processing', 'in_review', 'not_approved', 'failed'];

/** The one status a video has in Studio. The first match wins. */
export function studioVideoStatus(video: {
  uploadStatus?: unknown;
  processingStatus?: unknown;
  r2?: { status?: unknown } | null;
  scheduledPublishStatus?: unknown;
  isDraft?: unknown;
  /** Waiting for its premiere (wiki E17) */
  premiereHold?: unknown;
  /** Pre-publication review (video-review.ts): checking, in_review, appealed → In review; rejected → Not approved */
  review?: { status?: unknown } | null;
  /** Flagged by processing (stalled, needs_reupload, encode_failed): a video that is not ready has failed */
  processingIssue?: { kind?: unknown } | null;
}): StudioVideoStatus {
  const { uploadStatus, processingStatus, scheduledPublishStatus, isDraft } = video;
  const review = video.review?.status;
  const failedUpload = uploadFailed(video);
  // Retrying the R2 job leaves the upload's terminal flag in place until a rendition is ready.
  // A healthy video with a secondary copy rebuilding keeps its normal Studio status.
  if ((failedUpload || uploadStatus === 'processing') && studioTranscodeState(video)) return 'processing';
  if (failedUpload || scheduledPublishStatus === 'failed') return 'failed';
  if (uploadStatus === 'initiated' || uploadStatus === 'uploading' || uploadStatus === 'processing') return 'processing';
  if (processingStatus === 'pending' || processingStatus === 'processing' || processingStatus === 'transcoding') return 'processing';
  if (review === 'checking' || review === 'in_review' || review === 'appealed') return 'in_review';
  if (review === 'rejected') return 'not_approved';
  if (scheduledPublishStatus === 'scheduled' || scheduledPublishStatus === 'publishing' || video.premiereHold) return 'scheduled';
  return isDraft === true ? 'drafts' : 'published';
}

export function studioTranscodeState(video: { r2?: { status?: unknown } | null }): 'queued' | 'transcoding' | undefined {
  const status = video.r2?.status;
  return status === 'queued' || status === 'transcoding' ? status : undefined;
}

const FLAGGED_ISSUES: readonly unknown[] = ['stalled', 'needs_reupload', 'encode_failed'];

/**
 * The upload or its processing failed: so marked, or flagged while it is not ready (a stalled one is
 * never coming: processing flagged it and stopped checking).
 */
function uploadFailed(video: { uploadStatus?: unknown; processingStatus?: unknown; processingIssue?: { kind?: unknown } | null }): boolean {
  if (video.uploadStatus === 'failed' || video.processingStatus === 'failed') return true;
  return video.uploadStatus !== 'ready' && video.uploadStatus !== undefined && video.uploadStatus !== null && FLAGGED_ISSUES.includes(video.processingIssue?.kind);
}

/** What a Retry on a failed video should do. Null when the video hasn't failed. */
export function studioFailureKind(video: { uploadStatus?: unknown; processingStatus?: unknown; scheduledPublishStatus?: unknown; processingIssue?: { kind?: unknown } | null }): 'upload' | 'publish' | null {
  if (uploadFailed(video)) return 'upload';
  return video.scheduledPublishStatus === 'failed' ? 'publish' : null;
}
