// tenant-safe file: its state is used in the browser only, where a page is one brand's
/**
 * The upload limits of the signed-in account's tier (#1429; admin Tiers page): the largest file,
 * the longest video and the files one batch may start. Read from /api/me/creator; the server checks
 * every initiate again (413 `upload_too_large`), so these are hints that save a wasted upload.
 */
import { fillTemplate, tierUploadLimits, UPLOAD_BATCH_FILES_CEILING, type AppTranslations, type CreatorAccess, type TierUploadLimits } from '@al-ummah/shared-types';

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

const MB = 1024 * 1024;

/** "500 MB", "5 GB", "1.5 GB" in the page's language. */
export function formatSizeLimit(t: Pick<AppTranslations, 'creator'>, bytes: number, lang = 'en'): string {
  const mb = Math.round(bytes / MB);
  if (mb >= 1024) return fillTemplate(lang, t.creator.sizeGb, { count: Math.round((mb / 1024) * 10) / 10 });
  return fillTemplate(lang, t.creator.sizeMb, { count: mb });
}

/** "90 minutes", "2 hours" in the page's language (whole hours from 90 minutes). */
export function formatLengthLimit(t: Pick<AppTranslations, 'creator'>, seconds: number, lang = 'en'): string {
  const minutes = Math.round(seconds / 60);
  if (minutes >= 90 && minutes % 60 === 0) return fillTemplate(lang, t.creator.hours, { count: minutes / 60 });
  return minutes === 1 ? t.creator.minute : fillTemplate(lang, t.creator.minutes, { count: minutes });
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

/**
 * The first file over the tier's size or length limit, with the message to show; null when they all
 * fit. Lengths are read only while the tier has a length limit (no extra work otherwise).
 */
export async function checkFilesAgainstLimits(
  files: readonly File[],
  limits: TierUploadLimits,
  t: Pick<AppTranslations, 'creator'>,
  lang: string,
  isolate: (name: string) => string = (n) => n,
  probe: (file: File) => Promise<number | null> = probeVideoSeconds,
): Promise<{ message: string; durations: (number | null)[] } | { message: null; durations: (number | null)[] }> {
  const durations: (number | null)[] = files.map(() => null);
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (limits.maxFileBytes !== null && file.size > limits.maxFileBytes) {
      return { message: fillTemplate(lang, t.creator.fileTooLarge, { filename: isolate(file.name), size: formatSizeLimit(t, limits.maxFileBytes, lang) }), durations };
    }
    if (limits.maxDurationSeconds !== null) {
      const seconds = await probe(file);
      durations[i] = seconds;
      if (seconds !== null) measured.set(file, seconds);
      if (seconds !== null && seconds > limits.maxDurationSeconds) {
        return { message: fillTemplate(lang, t.creator.videoTooLong, { filename: isolate(file.name), duration: formatLengthLimit(t, limits.maxDurationSeconds, lang) }), durations };
      }
    }
  }
  return { message: null, durations };
}
