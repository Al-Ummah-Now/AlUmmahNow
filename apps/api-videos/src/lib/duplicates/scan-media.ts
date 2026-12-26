import { hashOriginalSlice, isHashProgress, sliceBytes, type HashProgress } from './hash-original';
import type { DuplicateEvidence } from './evidence';
import type { EvidenceMedia, EvidenceVideo } from './index-evidence';
import { perceptualEvidence, perceptualReadable, renditionEvidenceSlice, renditionReadable, type DuplicateMediaEnv } from './media-evidence';

/**
 * The media read of one video, kept in the scan job's params between deliveries. Each delivery does at most one
 * bounded read: one slice of a hash (MEDIA_SLICE_BYTES) or one frame request to the media worker. What is done is
 * kept here, so a delivery that is cut off loses at most its own slice, and its retry continues from the last one.
 */
export interface MediaProgress {
  videoId: string;
  inputRevision: string;
  /** The original's SHA-256, once hashed (null: no original kept) */
  digest?: string | null;
  original?: HashProgress;
  visual?: Pick<DuplicateEvidence, 'thumbnailHash' | 'keyframeHashes'>;
  /** The rendition evidence, once read (null: none) */
  rendition?: DuplicateEvidence['rendition'] | null;
  renditionHash?: HashProgress;
  /** Deliveries cut off at this point: a multi-video scan leaves the media to the video's own job after two */
  cutOffs?: number;
  /** How often this read waited for a busy media service */
  waits?: number;
}

export interface ScanMediaEnv extends DuplicateMediaEnv {
  MEDIA_ORIGINALS?: R2Bucket;
  /** Tests only: a smaller slice */
  DUPLICATE_MEDIA_SLICE_BYTES?: unknown;
}

/** Thrown when this delivery's one read is used: the job saves `progress` and continues in the next delivery. */
export class MediaReadPending extends Error {
  constructor(readonly progress: MediaProgress) {
    super('The media read continues in the next delivery');
  }
}

/** The progress of this video's read, if `value` is one for the same video and inputs. */
export function mediaProgressFor(value: unknown, videoId: string, inputRevision: string): MediaProgress {
  const progress = value as MediaProgress | null;
  if (progress && typeof progress === 'object' && progress.videoId === videoId && progress.inputRevision === inputRevision) {
    return {
      ...progress,
      original: isHashProgress(progress.original) ? progress.original : undefined,
      renditionHash: isHashProgress(progress.renditionHash) ? progress.renditionHash : undefined,
    };
  }
  return { videoId, inputRevision };
}

/** The media reads of one delivery: at most one that reads media (hashed bytes or a frame request), then MediaReadPending. */
export class SlicedMedia implements EvidenceMedia {
  private used = false;

  constructor(private readonly env: ScanMediaEnv, private readonly video: EvidenceVideo, readonly progress: MediaProgress) {}

  /** Before a read of media: one per delivery */
  private take(): void {
    if (this.used) throw new MediaReadPending(this.progress);
  }

  async digest(): Promise<string | null> {
    if (this.progress.digest !== undefined) return this.progress.digest;
    if (!this.env.MEDIA_ORIGINALS) return null;
    this.take();
    const result = await hashOriginalSlice(this.env.MEDIA_ORIGINALS, this.video.id, this.progress.original, sliceBytes(this.env.DUPLICATE_MEDIA_SLICE_BYTES));
    if (result) this.used = true;
    if (result && 'progress' in result) {
      this.progress.original = result.progress;
      throw new MediaReadPending(this.progress);
    }
    this.progress.digest = result && 'sha256' in result ? result.sha256 : null;
    delete this.progress.original;
    return this.progress.digest;
  }

  async visual(): Promise<Pick<DuplicateEvidence, 'thumbnailHash' | 'keyframeHashes'>> {
    if (this.progress.visual) return this.progress.visual;
    if (perceptualReadable(this.env, this.video)) {
      this.take();
      this.used = true;
    }
    this.progress.visual = await perceptualEvidence(this.env, this.video);
    return this.progress.visual;
  }

  async rendition(): Promise<DuplicateEvidence['rendition']> {
    if (this.progress.rendition !== undefined) return this.progress.rendition ?? undefined;
    if (renditionReadable(this.env, this.video)) this.take();
    const result = await renditionEvidenceSlice(this.env, this.video, this.progress.renditionHash, sliceBytes(this.env.DUPLICATE_MEDIA_SLICE_BYTES));
    if (result) this.used = true;
    if (result && 'progress' in result) {
      this.progress.renditionHash = result.progress;
      throw new MediaReadPending(this.progress);
    }
    this.progress.rendition = result && 'rendition' in result ? result.rendition : null;
    delete this.progress.renditionHash;
    return this.progress.rendition ?? undefined;
  }
}
