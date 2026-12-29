/**
 * The parts of an upload Bunny takes (store-arriving.ts): each part is a PATCH of its own at Bunny, and the same bytes
 * go to our own copy (originals.ts).
 *
 * When the way to Bunny breaks in the middle of a part, only Bunny knows how much of it counts: it is asked, and gets
 * the rest from the bytes held here. The client does not send them again.
 *
 * The copy never fails the upload: without it the transcode reads Bunny's file.
 */
import { logger } from '../logger';
import type { OriginalsEnv } from './originals';
import { r2PartStore, type PartMemory } from './r2-tus';
import type { PartStore } from './store-arriving';

/** Bunny answered a PATCH, but did not take the part. */
export class BunnyPartRefused extends Error {
	constructor(readonly status: number, readonly statusText: string) {
		super(`Upload service answered ${status}`);
	}
}
/** Bunny said yes without a credible offset. */
export class BunnyOffsetUnconfirmed extends Error {}

/** Waits before a part whose PATCH broke is sent again. */
export const BUNNY_PART_RETRY_DELAYS_MS = [500, 2000] as const;
/** Waits before asking Bunny again where it is: it can hold an upload for a moment after a PATCH broke. */
export const BUNNY_OFFSET_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

export interface BunnyPartsInput {
	/** Sends one request to the upload at Bunny, signed */
	request(method: 'PATCH' | 'HEAD', headers: Record<string, string>, body?: Uint8Array): Promise<Response>;
	fileSize: number;
	copy: { env: OriginalsEnv; videoId: string; uploadKey: string; memory?: PartMemory };
}

const offsetOf = (response: Response): number | null => {
	const value = response.headers.get('Upload-Offset');
	return value !== null && /^\d+$/.test(value) ? Number(value) : null;
};

export function bunnyPartStore({ request, fileSize, copy }: BunnyPartsInput): PartStore {
	const own = copy.env.MEDIA_ORIGINALS ? r2PartStore(copy.env, { videoId: copy.videoId, uploadKey: copy.uploadKey, memory: copy.memory, overwrite: true }) : null;

	const patch = async (offset: number, body: Uint8Array): Promise<void> => {
		const response = await request('PATCH', { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) }, body);
		await response.body?.cancel().catch(() => undefined);
		if (!response.ok) throw new BunnyPartRefused(response.status, response.statusText);
		const now = offsetOf(response);
		if (now === null || now !== offset + body.length || now > fileSize) throw new BunnyOffsetUnconfirmed('Upload service did not confirm the offset');
	};
	const whereBunnyIs = async (from: number, to: number): Promise<number> => {
		for (let attempt = 0; ; attempt++) {
			const response = await request('HEAD', {});
			const at = response.ok ? offsetOf(response) : null;
			if (at !== null && at >= from && at <= to) return at;
			const busy = response.status === 409 || response.status === 423 || response.status >= 500;
			if (!busy || attempt >= BUNNY_OFFSET_RETRY_DELAYS_MS.length) {
				throw response.ok ? new BunnyOffsetUnconfirmed('Upload service did not confirm the offset') : new BunnyPartRefused(response.status, response.statusText);
			}
			await new Promise((resolve) => setTimeout(resolve, BUNNY_OFFSET_RETRY_DELAYS_MS[attempt]));
		}
	};
	const keepCopy = async (offset: number, write: Promise<void>) => {
		await write.catch((error) => logger.warn('[Originals] PATCH copy failed; this upload will use Bunny for R2', {
			videoId: copy.videoId, offset, error: error instanceof Error ? error.message : String(error),
		}));
	};

	return {
		async put(offset, bytes) {
			const copied = own ? keepCopy(offset, own.put(offset, bytes)) : undefined;
			try {
				let from = offset;
				for (let attempt = 0; ; attempt++) {
					try {
						if (attempt > 0) from = await whereBunnyIs(offset, offset + bytes.length);
						if (from < offset + bytes.length) await patch(from, bytes.subarray(from - offset));
						return;
					} catch (error) {
						// Bunny answered: the client hears it. Only a broken way to Bunny is tried again
						if (error instanceof BunnyPartRefused || error instanceof BunnyOffsetUnconfirmed || attempt >= BUNNY_PART_RETRY_DELAYS_MS.length) throw error;
						await new Promise((resolve) => setTimeout(resolve, BUNNY_PART_RETRY_DELAYS_MS[attempt]));
					}
				}
			} finally {
				await copied;
			}
		},
	};
}
