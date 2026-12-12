import {
  originalManifestKey, originalPrefix, partsFromKeys, planOriginalRange, withStorageRetry,
  type OriginalManifest,
} from '@al-ummah/shared-types';

interface OriginalHash {
  uploadId: string;
  sizeBytes: number;
  sha256: string;
}

type DigestStream = WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> };
type DigestStreamConstructor = new (algorithm: string) => DigestStream;

/** Read the same byte ranges the media worker serves, hashing overlaps exactly once. */
export async function hashStoredOriginal(
  bucket: R2Bucket,
  videoId: string,
  Digest = (crypto as unknown as { DigestStream: DigestStreamConstructor }).DigestStream,
): Promise<OriginalHash | null> {
  const key = originalManifestKey(videoId);
  const object = await withStorageRetry('get', () => bucket.get(key));
  if (!object) return null;
  const manifest = await object.json<OriginalManifest>();
  if (!Number.isSafeInteger(manifest.size) || manifest.size <= 0 || !manifest.uploadId) {
    throw new Error('Invalid original manifest');
  }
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
  const ranges = planOriginalRange(parts, 0, manifest.size - 1);
  const bytes = ranges.reduce((total, range) => total + range.to - range.from + 1, 0);
  if (bytes !== manifest.size) throw new Error('Original parts do not cover the file');

  const stream = new Digest('SHA-256');
  // Aborting a digest rejects its result independently of the pipe.
  void stream.digest.catch(() => undefined);
  try {
    for (const range of ranges) {
      const length = range.to - range.from + 1;
      const part = await withStorageRetry('get', () => bucket.get(range.key, {
        range: { offset: range.from, length },
      }));
      if (!part) throw new Error('Original part is missing');
      let read = 0;
      const measure = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          read += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      await part.body.pipeThrough(measure).pipeTo(stream, { preventClose: true });
      if (read !== length) throw new Error('Original part length changed');
    }
    await stream.close();
    const digest = await stream.digest;
    const current = await withStorageRetry('head', () => bucket.head(key));
    if (current?.etag !== object.etag) throw new Error('Original changed while hashing');
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return { uploadId: manifest.uploadId, sizeBytes: bytes, sha256 };
  } catch (error) {
    await stream.abort(error).catch(() => undefined);
    throw error;
  }
}
