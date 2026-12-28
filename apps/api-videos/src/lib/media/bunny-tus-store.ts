/**
 * The parts of an upload Bunny takes (store-arriving.ts): each part is a PATCH of its own at Bunny, so Bunny's offset
 * moves while a slow piece is still coming, and the same bytes go to our own copy (originals.ts).
 *
 * What Bunny does not allow: it says only after a PATCH has ended how much of it was kept, and it takes one PATCH at a
 * time. So the bytes after the last finished part depend on us: they are held and sent again from the offset Bunny
 * names. If our own process ends in that moment, up to one part (25 s or 8 MB) is sent again by the app.
 *
 * The copy never fails the upload: without it the transcode reads Bunny's file.
 */
import { logger } from '../logger';
import type { OriginalsEnv } from './originals';
import { knownLengthStream, r2PartStore } from './r2-tus';
import type { PartStore, PartStream } from './store-arriving';

/** Bunny answered a PATCH, but did not take the part. */
export class BunnyPartRefused extends Error {
	constructor(readonly status: number, readonly statusText: string) {
		super(`Upload service answered ${status}`);
	}
}
/** Bunny said yes without a credible offset. */
export class BunnyOffsetUnconfirmed extends Error {}

/** Waits before asking Bunny again where it is: it can hold an upload for a moment after a PATCH broke. */
export const BUNNY_OFFSET_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

export interface BunnyPartsInput {
	/** Sends one request to the upload at Bunny, signed */
	request(method: 'PATCH' | 'HEAD', headers: Record<string, string>, body?: ReadableStream<Uint8Array> | Uint8Array): Promise<Response>;
	fileSize: number;
	copy: { env: OriginalsEnv; videoId: string; uploadKey: string };
}

const offsetOf = (response: Response): number | null => {
	const value = response.headers.get('Upload-Offset');
	return value !== null && /^\d+$/.test(value) ? Number(value) : null;
};

export function bunnyPartStore({ request, fileSize, copy }: BunnyPartsInput): PartStore {
	const own = copy.env.MEDIA_ORIGINALS ? r2PartStore(copy.env, { videoId: copy.videoId, uploadKey: copy.uploadKey, overwrite: true }) : null;
	/** A PATCH broke or was refused in the middle: only Bunny knows how much of it counts */
	let unsure = false;

	const patch = async (offset: number, length: number, body: ReadableStream<Uint8Array> | Uint8Array): Promise<void> => {
		const response = await request('PATCH', { 'Content-Type': 'application/offset+octet-stream', 'Upload-Offset': String(offset) }, body);
		await response.body?.cancel().catch(() => undefined);
		if (!response.ok) throw new BunnyPartRefused(response.status, response.statusText);
		const now = offsetOf(response);
		if (now === null || now !== offset + length || now > fileSize) throw new BunnyOffsetUnconfirmed('Upload service did not confirm the offset');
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
		worthAnotherTry: () => unsure,
		stream(offset, length): PartStream {
			const toBunny = knownLengthStream(length, (body) => patch(offset, length, body));
			const toCopy = own?.stream(offset, length);
			return {
				write(bytes) {
					toBunny.write(bytes);
					toCopy?.write(bytes);
				},
				async finish() {
					const copied = toCopy ? keepCopy(offset, toCopy.finish()) : undefined;
					try {
						await toBunny.finish();
					} finally {
						await copied;
					}
				},
				async drop() {
					unsure = true;
					await Promise.all([toBunny.drop(), toCopy?.drop()]);
				},
			};
		},
		async put(offset, bytes) {
			const copied = own ? keepCopy(offset, own.put(offset, bytes)) : undefined;
			try {
				let from = offset;
				if (unsure) {
					from = await whereBunnyIs(offset, offset + bytes.length);
					unsure = false;
				}
				const rest = bytes.subarray(from - offset);
				if (rest.length > 0) await patch(from, rest.length, rest);
			} finally {
				await copied;
			}
		},
	};
}
