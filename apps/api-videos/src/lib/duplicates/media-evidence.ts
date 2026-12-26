import { isMediaRev, isMediaVideoId, mediaPrefix, type VideoR2State } from '@al-ummah/shared-types';
import { getCachedSecret } from '../env-helpers';
import type { DuplicateEvidence } from './evidence';
import { hashBody, MEDIA_SLICE_BYTES, type HashProgress } from './hash-original';
import { ResumableSha256 } from './resumable-sha256';

export interface DuplicateMediaEnv {
  MEDIA_WORKER?: Fetcher;
  INTERNAL_API_KEY?: unknown;
  MEDIA?: R2Bucket;
  MEDIA_PRIVATE?: R2Bucket;
}

interface MediaVideo { id: string; r2?: VideoR2State; duration?: number }

const hash64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{16}$/.test(value);

/** The media service has no room for the request now: nothing is wrong with the video, so the scan waits. */
export class MediaServiceBusy extends Error {
  constructor(reason: string) {
    super(`Media evidence service busy (${reason})`);
  }
}

/** Whether perceptualEvidence sends a request (otherwise it answers {} at once). */
export function perceptualReadable(env: DuplicateMediaEnv, video: MediaVideo): boolean {
  return !!env.MEDIA_WORKER && isMediaVideoId(video.id) && Number.isFinite(video.duration) && video.duration > 0;
}

export async function perceptualEvidence(env: DuplicateMediaEnv, video: MediaVideo): Promise<Pick<
  DuplicateEvidence, 'thumbnailHash' | 'keyframeHashes'
>> {
  if (!perceptualReadable(env, video)) return {};
  const token = await getCachedSecret(env.INTERNAL_API_KEY, 'INTERNAL_API_KEY');
  if (!token) return {};
  const state = video.r2?.status === 'ready' ? video.r2 : video.r2?.previous;
  const rung = state?.result?.rungs?.[0]?.name;
  const rendition = state && isMediaRev(state.rev) && typeof rung === 'string'
    ? { access: state.access, rev: state.rev, rung } : undefined;
  const result = await env.MEDIA_WORKER.fetch(`https://media.internal/internal/duplicate-frames/${encodeURIComponent(video.id)}`, {
    method: 'POST', headers: { 'X-API-Key': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ durationSeconds: video.duration, rendition }),
  });
  if (result.status === 404) return {};
  if (!result.ok) {
    const said = await result.json<{ error?: unknown }>().then((body) => body?.error, () => undefined);
    const reason = `HTTP ${result.status}${typeof said === 'string' && /^[a-z_ ]{1,40}$/i.test(said) ? `, ${said}` : ''}`;
    // 409: another scan of this video has the container; 503: no container to be had right now
    if (result.status === 409 || result.status === 503) throw new MediaServiceBusy(reason);
    throw new Error(`Media evidence service unavailable (${reason})`);
  }
  const value = await result.json<{ thumbnailHash?: unknown; keyframeHashes?: unknown }>();
  return {
    thumbnailHash: hash64(value.thumbnailHash) ? value.thumbnailHash : undefined,
    keyframeHashes: Array.isArray(value.keyframeHashes)
      ? value.keyframeHashes.slice(0, 3).map((item) => hash64(item) ? item : null) : undefined,
  };
}

/** The progressive MP4 a rendition digest is taken of, or none. */
function renditionFile(env: DuplicateMediaEnv, video: MediaVideo) {
  const state = video.r2?.status === 'ready' ? video.r2 : video.r2?.previous;
  const mp4 = state?.result?.mp4;
  const bucket = state?.access === 'pub' ? env.MEDIA : env.MEDIA_PRIVATE;
  if (!state || !mp4 || !bucket || !isMediaRev(state.rev) || !isMediaVideoId(video.id) || !/^[A-Za-z0-9._-]+\.mp4$/.test(mp4.file)) return null;
  return {
    bucket, key: `${mediaPrefix(state.access, video.id, state.rev)}/${mp4.file}`,
    representation: `mp4-v1:${mp4.rung}:${mp4.width}x${mp4.height}`,
  };
}

/** Whether the video has a progressive MP4 to take a digest of (no read). */
export function renditionReadable(env: DuplicateMediaEnv, video: MediaVideo): boolean {
  return renditionFile(env, video) !== null;
}

/**
 * The next slice of the digest of a video's progressive MP4 (see hashOriginalSlice): done with the evidence, or the
 * progress to continue from. A changed file (another etag) starts over. Null: no MP4.
 */
export async function renditionEvidenceSlice(
  env: DuplicateMediaEnv, video: MediaVideo, progress: HashProgress | undefined, maxBytes = MEDIA_SLICE_BYTES,
): Promise<{ done: true; rendition: DuplicateEvidence['rendition'] } | { done: false; progress: HashProgress } | null> {
  const file = renditionFile(env, video);
  if (!file) return null;
  const head = await file.bucket.head(file.key);
  if (!head) return null;
  const from = progress && progress.key === file.key && progress.etag === head.etag && progress.size === head.size ? progress : undefined;
  const offset = from?.offset ?? 0;
  const length = Math.min(head.size, offset + maxBytes) - offset;
  const hash = new ResumableSha256(from?.state);
  if (length > 0) {
    const media = await file.bucket.get(file.key, { range: { offset, length }, onlyIf: { etagMatches: head.etag } });
    if (!media || !('body' in media) || !media.body) throw new Error('Rendition changed while hashing');
    await hashBody(media.body, length, hash);
  }
  if (offset + length < head.size) {
    return { done: false, progress: { key: file.key, etag: head.etag, size: head.size, offset: offset + length, state: hash.save() } };
  }
  return { done: true, rendition: { representation: file.representation, digest: hash.hex() } };
}
