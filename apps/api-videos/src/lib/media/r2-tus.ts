/**
 * Our own TUS upload target (docs/media-delivery/PROVIDERS.md §Ingest): when Bunny does not take an
 * upload, the TUS proxy (endpoints/video/tus/tusProxy.ts) writes each PATCH, in parts (store-arriving.ts), into the originals bucket under the same keys the copy of a Bunny upload uses
 * (src/<videoId>/<uploadKey>/<offset>), so completeOriginal, the transcoder and retention work unchanged.
 *
 * The offset is the contiguous coverage of the stored parts from byte 0: no session write per
 * chunk. A conditional PATCH write protects a committed part when two requests see the same
 * offset, and a resumed upload continues exactly where the stored bytes end.
 *
 * Clients on a slow line send small pieces, down to MIN_TUS_CHUNK_BYTES. Small parts next to each other are joined
 * into one of about PART_BYTES, so a file of 2 GB sent that way ends as some hundred objects, not 32,000.
 */
import { originalPartKey, originalPrefix, partsFromKeys } from '@al-ummah/shared-types';
import { logger } from '../logger';
import type { OriginalsEnv } from './originals';
import { PART_BYTES, type PartStore } from './store-arriving';

/** Largest PATCH accepted (Workers take at most 100 MB per request). */
export const MAX_R2_PATCH_BYTES = 100_000_000;

/**
 * Smallest piece worth sending, told to clients as `minChunkSize`. A piece that breaks is lost whole, so a client
 * sizes its pieces by the speed it measures: a few seconds each. Below this the headers cost more than they save.
 */
export const MIN_TUS_CHUNK_BYTES = 64 * 1024;

/**
 * Chunk size recommended for an upload to our own target on a good line.
 * Under MAX_R2_PATCH_BYTES, and the ceiling of the native clients (Core aun-upload MAX_CHUNK).
 * Uploads Bunny takes keep Bunny's 5 MiB (lib/bunny/tus.ts).
 */
export const R2_TUS_CHUNK_BYTES = 64 * 1024 * 1024;

async function listParts(bucket: R2Bucket, videoId: string, uploadKey: string): Promise<{ key: string; size: number; uploaded?: Date }[]> {
	const out: { key: string; size: number; uploaded?: Date }[] = [];
	let cursor: string | undefined;
	do {
		const page = await bucket.list({ prefix: `${originalPrefix(videoId)}${uploadKey}/`, cursor, limit: 1000 });
		for (const o of page.objects) out.push({ key: o.key, size: o.size, uploaded: o.uploaded });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return out;
}

/** When the newest part of an upload was stored (also our copy of an upload Bunny takes); null without a part. */
export async function lastPartStoredAt(env: OriginalsEnv, videoId: string, uploadKey: string): Promise<number | null> {
	if (!env.MEDIA_ORIGINALS) return null;
	const times = (await listParts(env.MEDIA_ORIGINALS, videoId, uploadKey)).map((o) => o.uploaded?.getTime() ?? NaN).filter(Number.isFinite);
	return times.length ? times.reduce((a, b) => Math.max(a, b)) : null;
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

/** Parts below this are joined. */
export const SMALL_PART_BYTES = 1024 * 1024;
/** Small parts joined at most at once: a step reads each of them. */
export const JOIN_PARTS_MAX = 128;
/** Reads at the same time (a Worker has 6 connections). */
const JOIN_READS = 6;

/**
 * What the upload's gate remembers between two PATCHes: where the stored bytes end, so the parts are not listed for
 * every piece, and the small parts at the end that are not joined yet. Lost with the gate: the parts are listed once.
 */
export interface PartMemory {
	end: number | null;
	small: { key: string; size: number }[];
}
export const newPartMemory = (): PartMemory => ({ end: null, small: [] });
export function forgetParts(memory: PartMemory): void {
	memory.end = null;
	memory.small = [];
}

/** Lists the parts and remembers where they end. Throws when the bucket fails. */
export async function readParts(env: OriginalsEnv, videoId: string, uploadKey: string, memory: PartMemory): Promise<number> {
	if (!env.MEDIA_ORIGINALS) throw new Error('MEDIA_ORIGINALS is not bound');
	forgetParts(memory);
	let end = 0;
	let small: PartMemory['small'] = [];
	for (const part of partsFromKeys(await listParts(env.MEDIA_ORIGINALS, videoId, uploadKey), videoId, uploadKey)) {
		if (part.offset > end) break;
		if (part.offset + part.size <= end) continue; // inside a joined part
		if (part.offset < end) small = [];
		small = part.size < SMALL_PART_BYTES ? [...small, { key: part.key, size: part.size }] : [];
		end = part.offset + part.size;
	}
	memory.small = small.slice(-(JOIN_PARTS_MAX - 1));
	memory.end = end;
	return end;
}

/**
 * Writes the remembered small parts as one, over the first of them, then removes the others. Every moment in between
 * is a complete upload: the joined part holds the bytes of those not yet removed. Never fails the piece.
 */
async function joinSmallParts(bucket: R2Bucket, memory: PartMemory): Promise<void> {
	const parts = memory.small;
	memory.small = [];
	try {
		const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.size, 0));
		const starts = parts.map(((at) => (part: { size: number }) => { at += part.size; return at - part.size; })(0));
		for (let i = 0; i < parts.length; i += JOIN_READS) {
			await Promise.all(parts.slice(i, i + JOIN_READS).map(async (part, n) => {
				const bytes = new Uint8Array(await (await bucket.get(part.key))!.arrayBuffer());
				if (bytes.length !== part.size) throw new Error('A part changed while it was joined');
				joined.set(bytes, starts[i + n]);
			}));
		}
		await bucket.put(parts[0]!.key, joined, { httpMetadata: { contentType: 'application/octet-stream' } });
		await bucket.delete(parts.slice(1).map((part) => part.key));
	} catch (error) {
		logger.warn('[R2 TUS] Small parts were not joined; they stay as they are', { first: parts[0]?.key, parts: parts.length, error: error instanceof Error ? error.message : String(error) });
	}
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
export function r2PartStore(env: OriginalsEnv, p: { videoId: string; uploadKey: string; overwrite?: boolean; memory?: PartMemory }): PartStore {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) throw new Error('MEDIA_ORIGINALS is not bound');
	const memory = p.memory ?? newPartMemory();
	const write = async (key: string, bytes: Uint8Array): Promise<void> => {
		for (let attempt = 0; ; attempt++) {
			try {
				const stored = await bucket.put(key, bytes, {
					httpMetadata: { contentType: 'application/octet-stream' },
					...(p.overwrite ? {} : { onlyIf: { etagDoesNotMatch: '*' } }),
				});
				if (!p.overwrite && stored === null) throw new R2PartConflict('Upload part already stored');
				return;
			} catch (error) {
				if (error instanceof R2PartConflict || attempt >= R2_PART_RETRY_DELAYS_MS.length) throw error;
				await new Promise((resolve) => setTimeout(resolve, R2_PART_RETRY_DELAYS_MS[attempt]));
			}
		}
	};
	return {
		async put(offset, bytes) {
			const key = originalPartKey(p.videoId, p.uploadKey, offset);
			try {
				if (memory.end === null && offset > 0) await readParts(env, p.videoId, p.uploadKey, memory);
				await write(key, bytes);
			} catch (error) {
				forgetParts(memory);
				throw error;
			}
			if (memory.end !== offset || bytes.length >= SMALL_PART_BYTES) memory.small = [];
			if (bytes.length < SMALL_PART_BYTES) memory.small.push({ key, size: bytes.length });
			memory.end = offset + bytes.length;
			if (memory.small.length >= JOIN_PARTS_MAX || memory.small.reduce((sum, part) => sum + part.size, 0) >= PART_BYTES) await joinSmallParts(bucket, memory);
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
