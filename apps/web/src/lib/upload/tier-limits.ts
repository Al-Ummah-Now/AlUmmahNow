// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * The upload limits of the signed-in account's tier (#1429; admin Tiers page): the largest file,
 * the longest video and the files one batch may start. Read from /api/me/creator; the server checks
 * every initiate again (413 `upload_too_large`), so these are hints that save a wasted upload.
 */
import { tierUploadLimits, UPLOAD_BATCH_FILES_CEILING, type CreatorAccess, type TierUploadLimits } from '@al-ummah/shared-types';

/** The `problem` of a refusal for the video's length; without one it is the file's size */
export const TOO_LONG = 'video_too_long';

/** No limits and a full batch: an older server, or access not read yet (the server decides). */
export const NO_UPLOAD_LIMITS: TierUploadLimits = tierUploadLimits(null);

export function uploadLimitsOf(access: Pick<CreatorAccess, 'uploadLimits'> | null | undefined): TierUploadLimits {
  const l = access?.uploadLimits;
  if (!l) return NO_UPLOAD_LIMITS;
  return {
    maxFileBytes: typeof l.maxFileBytes === 'number' && l.maxFileBytes > 0 ? l.maxFileBytes : null,
    maxDurationSeconds: typeof l.maxDurationSeconds === 'number' && l.maxDurationSeconds > 0 ? l.maxDurationSeconds : null,
    maxBatchFiles: typeof l.maxBatchFiles === 'number' && l.maxBatchFiles >= 1 ? Math.min(l.maxBatchFiles, UPLOAD_BATCH_FILES_CEILING) : UPLOAD_BATCH_FILES_CEILING,
  };
}

/** The limits of a channel the user helps run: its owner's tier, from /api/me/creator (none listed: the server decides). */
export function channelUploadLimitsOf(access: Pick<CreatorAccess, 'channelUploadLimits'> | null | undefined, channelId: string): TierUploadLimits {
  const limits = access?.channelUploadLimits?.[channelId];
  return limits ? uploadLimitsOf({ uploadLimits: limits }) : NO_UPLOAD_LIMITS;
}

/** Lengths read on the page, sent with the initiate (`durationSeconds`) so the server checks them too. */
const measured = new WeakMap<Blob, number>();

export function measuredSeconds(file: Blob): number | undefined {
  return measured.get(file);
}

/** The video's length from its metadata, or null when the browser can't read it in time. */
export function probeVideoSeconds(file: Blob, timeoutMs = 8000): Promise<number | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) return Promise.resolve(null);
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (value: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export interface FileOverLimits {
  file: File;
  reason: 'large' | 'long';
}

/**
 * The files the tier does not take, and why: too large or too long. Lengths are read only while the tier has a
 * length limit (no extra work otherwise).
 */
export async function filesOverLimits(
  files: readonly File[],
  limits: TierUploadLimits,
  probe: (file: File) => Promise<number | null> = probeVideoSeconds,
): Promise<FileOverLimits[]> {
  const over: FileOverLimits[] = [];
  for (const file of files) {
    if (limits.maxFileBytes !== null && file.size > limits.maxFileBytes) {
      over.push({ file, reason: 'large' });
      continue;
    }
    if (limits.maxDurationSeconds === null) continue;
    const seconds = await probe(file);
    if (seconds === null) continue;
    measured.set(file, seconds);
    if (seconds > limits.maxDurationSeconds) over.push({ file, reason: 'long' });
  }
  return over;
}
