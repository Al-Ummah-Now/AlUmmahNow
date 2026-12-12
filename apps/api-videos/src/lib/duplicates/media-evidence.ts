import { isMediaRev, isMediaVideoId, mediaPrefix, type VideoR2State } from '@al-ummah/shared-types';
import { getCachedSecret } from '../env-helpers';
import type { DuplicateEvidence } from './evidence';

export interface DuplicateMediaEnv {
  MEDIA_WORKER?: Fetcher;
  INTERNAL_API_KEY?: unknown;
  MEDIA?: R2Bucket;
  MEDIA_PRIVATE?: R2Bucket;
}

interface MediaVideo { id: string; r2?: VideoR2State; duration?: number }

const hash64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{16}$/.test(value);

export async function perceptualEvidence(env: DuplicateMediaEnv, video: MediaVideo): Promise<Pick<
  DuplicateEvidence, 'thumbnailHash' | 'keyframeHashes'
>> {
  if (!env.MEDIA_WORKER || !isMediaVideoId(video.id) || !(Number.isFinite(video.duration) && video.duration > 0)) return {};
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
  if (!result.ok) throw new Error('Media evidence service unavailable');
  const value = await result.json<{ thumbnailHash?: unknown; keyframeHashes?: unknown }>();
  return {
    thumbnailHash: hash64(value.thumbnailHash) ? value.thumbnailHash : undefined,
    keyframeHashes: Array.isArray(value.keyframeHashes)
      ? value.keyframeHashes.slice(0, 3).map((item) => hash64(item) ? item : null) : undefined,
  };
}

export async function renditionEvidence(env: DuplicateMediaEnv, video: MediaVideo): Promise<DuplicateEvidence['rendition']> {
  const state = video.r2?.status === 'ready' ? video.r2 : video.r2?.previous;
  const mp4 = state?.result?.mp4;
  const bucket = state?.access === 'pub' ? env.MEDIA : env.MEDIA_PRIVATE;
  if (!state || !mp4 || !bucket || !isMediaRev(state.rev) || !isMediaVideoId(video.id) || !/^[A-Za-z0-9._-]+\.mp4$/.test(mp4.file)) return undefined;
  const media = await bucket.get(`${mediaPrefix(state.access, video.id, state.rev)}/${mp4.file}`);
  if (!media) return undefined;
  const Digest = (crypto as unknown as {
    DigestStream: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
  }).DigestStream;
  const stream = new Digest('SHA-256');
  void stream.digest.catch(() => undefined);
  await media.body.pipeTo(stream);
  return {
    representation: `mp4-v1:${mp4.rung}:${mp4.width}x${mp4.height}`,
    digest: Array.from(new Uint8Array(await stream.digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  };
}
