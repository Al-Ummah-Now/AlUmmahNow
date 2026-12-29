/**
 * Stores the body of one upload PATCH in parts of at most PART_BYTES (docs/media-delivery/SLOW-UPLOADS.md). A part
 * is held in memory until the store has it, so a store that fails for a moment is asked again here and the client
 * need not send the piece again over its slow line.
 *
 * Cloudflare hands a request over only when all of it is there, so a piece that breaks on its way never comes here.
 *
 * Parts are stored strictly one after another: a part is never stored before the one in front of it.
 */

/** Largest part. At 100 GB of fast uploads this is 12,500 writes. */
export const PART_BYTES = 8_000_000;
/** Bytes all uploads of one isolate (128 MB) may hold; each holds up to two parts, one filling and one being stored. */
const HELD_BYTES_MAX = 96_000_000;
const PART_BYTES_MIN = 1_000_000;

let active = 0; // tenant-safe: they share the memory of the isolate, whosever they are

/** The part size now: smaller parts when many uploads share the isolate's memory. */
export function partBytesFor(uploads: number): number {
	return Math.max(PART_BYTES_MIN, Math.min(PART_BYTES, Math.floor(HELD_BYTES_MAX / 2 / Math.max(1, uploads))));
}

export interface PartStore {
	/** Resolves when the bytes are stored; tries again itself what is worth another try. */
	put(offset: number, bytes: Uint8Array): Promise<void>;
}

export type ArrivalEnd =
	/** The whole body is stored */
	| 'complete'
	/** The body ended early: its whole parts are stored, the rest is not */
	| 'cut'
	/** More bytes than allowed */
	| 'overflow'
	| 'store_failed';

export interface Arrival {
	end: ArrivalEnd;
	/** Every byte before this offset is stored */
	offset: number;
	parts: number;
	error?: unknown;
}

export interface ArrivingBody {
	body: ReadableStream<Uint8Array>;
	offset: number;
	/** Bytes the request announced; null when it did not */
	length: number | null;
	/** Most bytes the body may have */
	room: number;
	store: PartStore;
	partBytes?: number;
}

export async function storeArriving(input: ArrivingBody): Promise<Arrival> {
	active++;
	try {
		return await run(input);
	} finally {
		active--;
	}
}

async function run({ body, offset: start, length, room, store, partBytes }: ArrivingBody): Promise<Arrival> {
	const limit = start + (length ?? room);
	const reader = body.getReader();
	let stored = start;
	let parts = 0;
	let failure: { error: unknown } | null = null;
	/** The part before the one being filled, on its way into the store */
	let saving: Promise<void> = Promise.resolve();

	let partStart = start;
	let held = 0;
	const emptyPart = () => new Uint8Array(Math.min(partBytes ?? partBytesFor(active), limit - partStart));
	let buffer = emptyPart();

	const save = async () => {
		await saving;
		if (failure || held === 0) return;
		const at = partStart;
		const bytes = buffer.subarray(0, held);
		saving = store.put(at, bytes).then(
			() => { stored = at + bytes.length; parts++; },
			(error: unknown) => { failure = { error }; },
		);
		partStart += held;
		held = 0;
		buffer = emptyPart();
	};
	const finish = async (end: ArrivalEnd, error?: unknown): Promise<Arrival> => {
		await saving;
		return failure ? { end: 'store_failed', offset: stored, parts, error: failure.error } : { end, offset: stored, parts, error };
	};

	try {
		for (;;) {
			if (failure) return await finish('store_failed');
			let next: ReadableStreamReadResult<Uint8Array>;
			try {
				next = await reader.read();
			} catch (error) {
				return await finish('cut', error);
			}
			if (next.done) {
				if (length !== null && partStart + held < limit) return await finish('cut');
				await save();
				return await finish('complete');
			}
			let bytes = next.value;
			if (partStart + held + bytes.length > limit) return await finish('overflow');
			while (bytes.length > 0) {
				const take = Math.min(bytes.length, buffer.length - held);
				buffer.set(bytes.subarray(0, take), held);
				held += take;
				bytes = bytes.subarray(take);
				// A body without a length may still run past its room: its last part waits for the end
				if (held === buffer.length && (length !== null || partStart + held < limit)) await save();
			}
		}
	} finally {
		// The rest of a body nobody will store (after a complete one this does nothing)
		void reader.cancel().catch(() => undefined);
	}
}
