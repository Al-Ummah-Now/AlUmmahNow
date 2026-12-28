/**
 * Our own TUS upload target (docs/media-delivery/PROVIDERS.md §Ingest): when Bunny does not take an
 * upload, the TUS proxy (endpoints/video/tus/tusProxy.ts) writes each PATCH, in parts as it arrives
 * (store-arriving.ts), into the originals bucket under the same keys the copy of a Bunny upload uses
 * (src/<videoId>/<uploadKey>/<offset>), so completeOriginal, the transcoder and retention work unchanged.
 *
 * The offset is the contiguous coverage of the stored parts from byte 0: no session write per
 * chunk. A conditional PATCH write protects a committed part when two requests see the same
 * offset, and a resumed upload continues exactly where the stored bytes end.
 */
import { originalPartKey, originalPrefix, partsFromKeys } from '@al-ummah/shared-types';
import { logger } from '../logger';
import type { OriginalsEnv } from './originals';
import { PART_BYTES, type PartStore, type PartStream } from './store-arriving';

/** Largest PATCH accepted (Workers take at most 100 MB per request). */
export const MAX_R2_PATCH_BYTES = 100_000_000;

/**
 * Chunk size recommended for an upload to our own target. It only sets how
 * often a client asks: the server stores a chunk in its own parts as it arrives (store-arriving.ts).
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
 * r2UploadOffset), so that one part proves the whole prefix. Clients send equal chunks and a fast line fills
 * whole parts, so the last part of a PATCH of this length is looked for (a HEAD, Class B, instead of a
 * ListObjects, Class A, per PATCH).
 * False when it is not found there (a resume, the short last chunk, a skipped or repeated offset): the
 * caller lists then. Throws when the bucket fails.
 */
export async function r2PartEndsAt(env: OriginalsEnv, videoId: string, uploadKey: string, offset: number, length: number): Promise<boolean> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	if (offset === 0) return true;
	if (!(length > 0) || length > offset) return false;
	const last = length % PART_BYTES || PART_BYTES;
	const before = await bucket.head(originalPartKey(videoId, uploadKey, offset - last));
	return !!before && before.size === last;
}

export class R2PartConflict extends Error {}

/** Store one part whose bytes are all here (an import). A repeated step writes the same bytes again. */
export async function writeR2Part(env: OriginalsEnv, p: { videoId: string; uploadKey: string; offset: number; bytes: Uint8Array }): Promise<void> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	await bucket.put(originalPartKey(p.videoId, p.uploadKey, p.offset), p.bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
}

/** Waits between tries of one part: its bytes are held, so the sender need not send them again. */
export const R2_PART_RETRY_DELAYS_MS = [500, 2000] as const;

/**
 * The parts of one upload in the originals bucket. A part that is there is never written over, unless it is only the
 * copy of an upload Bunny takes (`overwrite`: Bunny's offset decides there, and the bytes are the same).
 */
export function r2PartStore(env: OriginalsEnv, p: { videoId: string; uploadKey: string; overwrite?: boolean }): PartStore {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	const write = async (offset: number, body: ReadableStream<Uint8Array> | Uint8Array): Promise<void> => {
		const stored = await bucket.put(originalPartKey(p.videoId, p.uploadKey, offset), body, {
			httpMetadata: { contentType: 'application/octet-stream' },
			...(p.overwrite ? {} : { onlyIf: { etagDoesNotMatch: '*' } }),
		});
		if (!p.overwrite && stored === null) throw new R2PartConflict('Upload part already stored');
	};
	const worthAnotherTry = (error: unknown) => !(error instanceof R2PartConflict);
	return {
		worthAnotherTry,
		stream: (offset, length) => knownLengthStream(length, (body) => write(offset, body)),
		async put(offset, bytes) {
			for (let attempt = 0; ; attempt++) {
				try {
					return await write(offset, bytes);
				} catch (error) {
					if (!worthAnotherTry(error) || attempt >= R2_PART_RETRY_DELAYS_MS.length) throw error;
					await new Promise((resolve) => setTimeout(resolve, R2_PART_RETRY_DELAYS_MS[attempt]));
				}
			}
		},
	};
}

/** A part sent to `send` while its bytes still come. */
export function knownLengthStream(length: number, send: (body: ReadableStream<Uint8Array>) => Promise<void>): PartStream {
	const fixed = new FixedLengthStream(length);
	const writer = fixed.writable.getWriter();
	writer.closed.catch(() => undefined);
	const sent = send(fixed.readable);
	const stop = (error: unknown) => {
		void writer.abort(error).catch(() => undefined);
		// A refused request may leave the stream unread
		if (!fixed.readable.locked) void fixed.readable.cancel(error).catch(() => undefined);
	};
	sent.catch(stop);
	return {
		write: (bytes) => void writer.write(bytes).catch(() => undefined),
		async finish() {
			void writer.close().catch(() => undefined);
			await sent;
		},
		async drop() {
			stop(new Error('Upload part ended early'));
			await sent.catch(() => undefined);
		},
	};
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
