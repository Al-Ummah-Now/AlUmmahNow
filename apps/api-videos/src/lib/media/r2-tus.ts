/**
 * Our own TUS upload target (docs/media-delivery/PROVIDERS.md §Ingest): when Bunny does not take an
 * upload, the TUS proxy (endpoints/video/tus/tusProxy.ts) writes each PATCH straight into the
 * originals bucket under the same keys the Bunny tee uses (src/<videoId>/<uploadKey>/<offset>), so
 * completeOriginal, the transcoder and retention work unchanged.
 *
 * The offset is the contiguous coverage of the stored parts from byte 0: no session write per
 * chunk. A conditional PATCH write protects a committed part when two requests see the same
 * offset, and a resumed upload continues exactly where the stored bytes end.
 */
import { originalPartKey, originalPrefix, partsFromKeys } from '@al-ummah/shared-types';
import { logger } from '../logger';
import type { OriginalsEnv } from './originals';

/** Largest PATCH accepted (Workers take at most 100 MB per request). */
export const MAX_R2_PATCH_BYTES = 100_000_000;

/**
 * Chunk size recommended for an upload to our own target. Each PATCH is one object (a Class A PUT), so
 * 64 MiB parts write a 330 MB source in 6 PUTs instead of 65 at 5 MiB, and the transcoder reads 6 parts.
 * Under MAX_R2_PATCH_BYTES, and the ceiling of the native clients (Core aun-upload MAX_CHUNK).
 * Uploads Bunny takes keep Bunny's 5 MiB (lib/bunny/tus.ts).
 */
export const R2_TUS_CHUNK_BYTES = 64 * 1024 * 1024;

async function listParts(bucket: R2Bucket, videoId: string, uploadKey: string): Promise<{ key: string; size: number }[]> {
	const out: { key: string; size: number }[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `${originalPrefix(videoId)}${uploadKey}/`, cursor, limit: 1000 });
		for (const o of page.objects) out.push({ key: o.key, size: o.size });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

/** Bytes stored from 0 without a gap. Throws when the bucket fails (the client retries). */
export async function r2UploadOffset(env: OriginalsEnv, videoId: string, uploadKey: string): Promise<number> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	let covered = 0;
	for (const p of partsFromKeys(await listParts(bucket, videoId, uploadKey), videoId, uploadKey)) {
		if (p.offset > covered) break;
		covered = Math.max(covered, p.offset + p.size);
	}
	return covered;
}

/**
 * Whether the stored parts reach `offset` without a gap, without listing them: the part that ends at
 * `offset` is there. Every part is written only after the bytes before it were proven (this check or
 * r2UploadOffset), so that one part proves the whole prefix. Clients send equal chunks, so the part is
 * looked for one PATCH length back (a HEAD, Class B, instead of a ListObjects, Class A, per PATCH).
 * False when it is not found there (a resume, the short last chunk, a skipped or repeated offset): the
 * caller lists then. Throws when the bucket fails.
 */
export async function r2PartEndsAt(env: OriginalsEnv, videoId: string, uploadKey: string, offset: number, length: number): Promise<boolean> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	if (offset === 0) return true;
	if (!(length > 0) || length > offset) return false;
	const before = await bucket.head(originalPartKey(videoId, uploadKey, offset - length));
	return !!before && before.size === length;
}

export class R2PartConflict extends Error {}

/** Store one PATCH body of a known length at `offset`. Throws when the bucket fails. */
export async function writeR2Part(env: OriginalsEnv, p: { videoId: string; uploadKey: string; offset: number; length: number; body: ReadableStream<Uint8Array>; createOnly?: boolean }): Promise<void> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	const fixed = new FixedLengthStream(p.length);
	const abort = new AbortController();
	const piped = p.body.pipeTo(fixed.writable, { signal: abort.signal });
	const stored = bucket.put(originalPartKey(p.videoId, p.uploadKey, p.offset), fixed.readable, {
		httpMetadata: { contentType: 'application/octet-stream' },
		...(p.createOnly ? { onlyIf: { etagDoesNotMatch: '*' } } : {}),
	}).then((object) => {
		if (p.createOnly && object === null) throw new R2PartConflict('Upload part already stored');
	});
	try {
		await Promise.all([stored, piped]);
	} catch (error) {
		abort.abort(error);
		// A rejected PUT may leave the transform unread, with a write blocked on backpressure.
		if (!fixed.readable.locked) await fixed.readable.cancel(error).catch(() => undefined);
		await piped.catch(() => undefined);
		throw error;
	}
}

/** The client gave up on the upload (TUS DELETE): its parts go. Never throws. */
export async function deleteR2Upload(env: OriginalsEnv, videoId: string, uploadKey: string): Promise<number> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) return 0;
	try {
		const keys = (await listParts(bucket, videoId, uploadKey)).map((o) => o.key);
		for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
		return keys.length;
	} catch (error) {
		logger.warn('[R2 TUS] Could not delete a terminated upload; deleting the video removes it', { videoId, uploadKey, error: error instanceof Error ? error.message : String(error) });
		return 0;
	}
}
