import {
  originalManifestKey, originalPrefix, partsFromKeys, planOriginalRange, withStorageRetry,
  type OriginalManifest,
} from '@al-ummah/shared-types';
import { isSha256State, ResumableSha256, type Sha256State } from './resumable-sha256';

/**
 * Bytes one delivery hashes at most. Hashing a whole original of several gigabytes in one delivery was cut off by
 * the worker's limits on every attempt (production 2026-12-15), so a file is hashed in slices of this size, one per
 * delivery, and the SHA-256 state between them is kept in the job. A multiple of 64 (a SHA-256 block).
 */
export const MEDIA_SLICE_BYTES = 64 * 1024 * 1024;

/** Parts one delivery reads at most: a slow upload is stored in thousands of small ones, and a delivery's requests are limited. */
export const MAX_SLICE_PARTS = 500;

/** Where a sliced hash got to: the object it reads, pinned by its etag, and the SHA-256 state after `offset` bytes. */
export interface HashProgress {
  key: string;
  etag: string;
  size: number;
  offset: number;
  state: Sha256State;
}

export type SliceResult = { done: true; sha256: string; sizeBytes: number } | { done: false; progress: HashProgress };

export function isHashProgress(value: unknown): value is HashProgress {
  const progress = value as HashProgress | null;
  return !!progress && typeof progress.key === 'string' && typeof progress.etag === 'string' &&
    Number.isSafeInteger(progress.size) && Number.isSafeInteger(progress.offset) && progress.offset > 0 &&
    progress.offset < progress.size && isSha256State(progress.state) && progress.state.bytes === progress.offset;
}

export function sliceBytes(configured: unknown): number {
  const value = Number(configured);
  return Number.isSafeInteger(value) && value >= 64 && value % 64 === 0 ? value : MEDIA_SLICE_BYTES;
}

/** Feeds `length` bytes of a body into the hash; fails unless exactly that many come. */
export async function hashBody(body: ReadableStream<Uint8Array>, length: number, hash: ResumableSha256): Promise<void> {
  const reader = body.getReader();
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > length) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Stored media length changed');
    }
    hash.update(value);
  }
  if (read !== length) throw new Error('Stored media length changed');
}

/**
 * Hashes the next slice of a video's kept original: the same byte ranges the media worker serves, overlaps once.
 * `progress` is what the slice before it returned. A changed original (another manifest etag) starts over.
 * Null: no original is kept.
 */
export async function hashOriginalSlice(
  bucket: R2Bucket, videoId: string, progress: HashProgress | undefined, maxBytes = MEDIA_SLICE_BYTES,
): Promise<SliceResult | null> {
  const key = originalManifestKey(videoId);
  const object = await withStorageRetry('get', () => bucket.get(key));
  if (!object) return null;
  const manifest = await object.json<OriginalManifest>();
  if (!Number.isSafeInteger(manifest.size) || manifest.size <= 0 || !manifest.uploadId) {
    throw new Error('Invalid original manifest');
  }
  const from = progress && progress.key === key && progress.etag === object.etag && progress.size === manifest.size ? progress : undefined;
  let parts = partsFromKeys(manifest.partIndex ?? [], videoId, manifest.uploadId);
  if (parts.length !== manifest.parts || !parts.length) {
    const objects: { key: string; size: number }[] = [];
    const prefix = `${originalPrefix(videoId)}${manifest.uploadId}/`;
    let cursor: string | undefined;
    do {
      const page = await withStorageRetry('list', () => bucket.list({ prefix, cursor, limit: 1000 }));
      objects.push(...page.objects.map(({ key, size }) => ({ key, size })));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    parts = partsFromKeys(objects, videoId, manifest.uploadId);
  }
  const offset = from?.offset ?? 0;
  let end = Math.min(manifest.size, offset + maxBytes) - 1;
  let ranges = planOriginalRange(parts, offset, end);
  if (ranges.length > MAX_SLICE_PARTS) {
    const read = ranges.slice(0, MAX_SLICE_PARTS).reduce((total, range) => total + range.to - range.from + 1, 0);
    // The state between two slices is saved on a SHA-256 block
    end = offset + Math.max(64, read - (read % 64)) - 1;
    ranges = planOriginalRange(parts, offset, end);
  }
  const bytes = ranges.reduce((total, range) => total + range.to - range.from + 1, 0);
  if (bytes !== end - offset + 1) throw new Error('Original parts do not cover the file');

  const hash = new ResumableSha256(from?.state);
  for (const range of ranges) {
    const length = range.to - range.from + 1;
    const part = await withStorageRetry('get', () => bucket.get(range.key, { range: { offset: range.from, length } }));
    if (!part) throw new Error('Original part is missing');
    await hashBody(part.body, length, hash);
  }
  if (end + 1 < manifest.size) {
    return { done: false, progress: { key, etag: object.etag, size: manifest.size, offset: end + 1, state: hash.save() } };
  }
  const current = await withStorageRetry('head', () => bucket.head(key));
  if (current?.etag !== object.etag) throw new Error('Original changed while hashing');
  return { done: true, sha256: hash.hex(), sizeBytes: manifest.size };
}
