import type { VideoObject } from '@/interfaces';
import { isUploadIssueCode, type AppTranslations } from '@al-ummah/shared-types';

/** The upload failed for good (flagged needs_reupload, or an older failed upload) */
export function needsReupload(video: VideoObject): boolean {
  return video.processingIssue?.kind === 'needs_reupload' || video.uploadStatus === 'failed';
}

/** Upload page in re-upload mode for this video (same video, details kept) */
export function reuploadHref(lang: string, video: Pick<VideoObject, 'id' | 'title' | 'titleLocalized' | 'originalFilename' | 'fileSize'>): string {
  const params = new URLSearchParams({ resume: video.id });
  setReuploadFileParams(params, video);
  return `/${lang}/upload?${params.toString()}`;
}

/**
 * The title (and each language's), the file name it was first uploaded with and its size, so the upload page can say which file to look
 * for and check the one picked (lib/upload/reupload-match.ts).
 */
export function setReuploadFileParams(
  params: URLSearchParams,
  video: { title?: string | null; titleLocalized?: Record<string, string | null | undefined> | null; originalFilename?: string | null; fileSize?: number | null },
): void {
  if (video.title) params.set('title', video.title);
  // Each language's title, so the form fills each box with its own (lib/upload/reupload-match.ts reuploadTitles)
  const en = video.titleLocalized?.en?.trim();
  const ar = video.titleLocalized?.ar?.trim();
  if (en) params.set('titleEn', en);
  if (ar) params.set('titleAr', ar);
  const file = video.originalFilename?.split(/[\\/]/).pop()?.trim();
  if (file) params.set('file', file.slice(0, 255));
  if (typeof video.fileSize === 'number' && Number.isSafeInteger(video.fileSize) && video.fileSize > 0) params.set('size', String(video.fileSize));
}

/** Whether its creator may send the file again: a file that arrived changed is imported again by the team. */
export function canReupload(video: Pick<VideoObject, 'processingIssue'>): boolean {
  return video.processingIssue?.code !== 'source_changed';
}

/** Why the video failed, in the page's language (the stored reason is English, for the logs). */
export function uploadIssueText(video: Pick<VideoObject, 'processingIssue'>, text: AppTranslations['upload']['issue']): string | null {
  const issue = video.processingIssue;
  if (!issue || issue.kind === 'stalled') return null;
  // A code or kind this build does not know (an older page): the kind's words, else none
  return (isUploadIssueCode(issue.code) ? text[issue.code] : undefined) ?? text[issue.kind === 'needs_reupload' && issue.canContinue ? 'upload_stopped' : issue.kind] ?? null;
}
