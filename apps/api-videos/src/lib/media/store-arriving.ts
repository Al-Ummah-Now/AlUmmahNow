/**
 * Stores the body of one upload PATCH while it arrives, in parts of its own, so that a line that breaks loses
 * almost nothing (docs/media-delivery/SLOW-UPLOADS.md). The client's piece size does not matter: a part ends after
 * PART_BYTES or PART_MS, whichever comes first, and what is held when the body breaks is stored too.
 *
 *   slow line   bytes wait in memory, at most PART_MS of them, then one write of a known length
 *   fast line   the write starts at once and the bytes run through it, so storing adds no wait; they are also held
 *               until the part is stored, so a break in the middle still keeps them
 *
 * Parts are stored strictly one after another: a part is never stored before the one in front of it.
 */

/** Largest part, so the most a crash of ours can lose. At 100 GB of fast uploads this is 12,500 writes. */
export const PART_BYTES = 8_000_000;
/** A part is stored at the latest this long after its first byte. */
export const PART_MS = 25_000;
/** Without a single byte for this long the sender is gone: what is held is stored and the upload is free again. */
export const IDLE_MS = 120_000;
/** A body that comes for longer than this is checked again (`mayGoOn`). */
export const CHECK_MS = 60_000;
/** Below this a write of held bytes takes no noticeable time. */
const STREAM_MIN_BYTES = 1_000_000;
const STREAM_AFTER_BYTES = 256 * 1024;
/** Start the write early only when the whole part is expected within this time. */
const STREAM_WITHIN_MS = 15_000;
/** Bytes all uploads of one isolate (128 MB) may hold; each holds up to two parts, one filling and one being stored. */
const HELD_BYTES_MAX = 96_000_000;
const PART_BYTES_MIN = 1_000_000;

let active = 0; // tenant-safe: they share the memory of the isolate, whosever they are

/** The part size now: smaller parts when many uploads share the isolate's memory. */
export function partBytesFor(uploads: number): number {
	return Math.max(PART_BYTES_MIN, Math.min(PART_BYTES, Math.floor(HELD_BYTES_MAX / 2 / Math.max(1, uploads))));
}

export interface PartStream {
	/** Never waits: the caller holds the same bytes until the part is stored. */
	write(bytes: Uint8Array): void;
	/** Every byte was written: resolves when the part is stored. */
	finish(): Promise<void>;
	/** The part will not be complete. */
	drop(): Promise<void>;
}

export interface PartStore {
	/** Start storing a part whose bytes are still coming. */
	stream(offset: number, length: number): PartStream;
	/** Store these bytes; also after a stream of the same part was dropped or failed. Resolves when they are stored. */
	put(offset: number, bytes: Uint8Array): Promise<void>;
	/** False: a failed stream is final (the store refused the part), `put` is not tried. */
	worthAnotherTry(error: unknown): boolean;
}

export type ArrivalEnd =
	/** The whole body is stored */
	| 'complete'
	/** The body broke or ended early */
	| 'cut'
	/** Another request of the same upload took over */
	| 'stopped'
	| 'idle'
	/** More bytes than allowed */
	| 'overflow'
	/** `mayGoOn` said no: the upload was closed while its bytes came */
	| 'refused'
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
	stop?: AbortSignal;
	/** Asked before a part is stored, at most every CHECK_MS: a slow body can outlive the permission it began with */
	mayGoOn?: () => Promise<boolean>;
	partBytes?: number;
	partMs?: number;
	idleMs?: number;
}

type Event = { kind: 'read'; result: ReadableStreamReadResult<Uint8Array> } | { kind: 'broken'; error: unknown } | { kind: 'time' } | { kind: 'stop' };

export async function storeArriving(input: ArrivingBody): Promise<Arrival> {
	active++;
	try {
		return await run(input);
	} finally {
		active--;
	}
}

async function run({ body, offset: start, length, room, store, stop, mayGoOn, partBytes, partMs = PART_MS, idleMs = IDLE_MS }: ArrivingBody): Promise<Arrival> {
	const limit = start + (length ?? room);
	const reader = body.getReader();
	let stored = start;
	let parts = 0;

	// The part being filled
	let partStart = start;
	let buffer = new Uint8Array(0);
	let held = 0;
	let firstByteAt = 0;
	let target = 0;
	let stream: PartStream | null = null;

	// The part before it, on its way into the store
	let commit: Promise<void> | null = null;
	let failure: { error: unknown } | null = null;
	let refused = false;
	let checkedAt = Date.now();

	const begin = () => {
		target = Math.min(partBytes ?? partBytesFor(active), limit - partStart);
		buffer = new Uint8Array(0);
		held = 0;
		stream = null;
	};
	const hold = (bytes: Uint8Array) => {
		if (held === 0) firstByteAt = Date.now();
		if (held + bytes.length > buffer.length) {
			const bigger = new Uint8Array(Math.min(target, Math.max(64 * 1024, buffer.length * 2, held + bytes.length)));
			bigger.set(buffer.subarray(0, held));
			buffer = bigger;
		}
		buffer.set(bytes, held);
		stream?.write(buffer.subarray(held, held + bytes.length));
		held += bytes.length;
	};
	/** A body without a length may still run past the room: its last part waits for the end of the body. */
	const lastOfUnknown = () => length === null && partStart + target >= limit;
	const streamIfFast = () => {
		if (stream || commit || target < STREAM_MIN_BYTES || held < STREAM_AFTER_BYTES || held >= target || lastOfUnknown()) return;
		if (((Date.now() - firstByteAt) * target) / held > STREAM_WITHIN_MS) return;
		const whole = new Uint8Array(target);
		whole.set(buffer.subarray(0, held));
		buffer = whole;
		stream = store.stream(partStart, target);
		stream.write(buffer.subarray(0, held));
	};
	/** Hand the filled part to the store, after the one before it. False when that one failed or the upload may not go on. */
	const seal = async (): Promise<boolean> => {
		await commit;
		if (!failure && held > 0 && mayGoOn && Date.now() - checkedAt >= CHECK_MS) {
			checkedAt = Date.now();
			refused = !(await mayGoOn());
		}
		if (failure || refused) {
			await (stream as PartStream | null)?.drop();
			stream = null;
			held = 0;
			return false;
		}
		if (held === 0) return true;
		const part = { at: partStart, bytes: buffer.subarray(0, held), stream: stream as PartStream | null, whole: held === target };
		commit = (async () => {
			try {
				if (part.stream && part.whole) {
					try {
						await part.stream.finish();
					} catch (error) {
						if (!store.worthAnotherTry(error)) throw error;
						await store.put(part.at, part.bytes);
					}
				} else {
					await part.stream?.drop();
					await store.put(part.at, part.bytes);
				}
				stored = part.at + part.bytes.length;
				parts++;
			} catch (error) {
				failure = { error };
			} finally {
				commit = null;
			}
		})();
		partStart += held;
		begin();
		return true;
	};
	const finish = async (end: ArrivalEnd, error?: unknown): Promise<Arrival> => {
		if (!refused) await seal();
		await commit;
		if (refused) return { end: 'refused', offset: stored, parts };
		const failed = failure as { error: unknown } | null;
		return failed ? { end: 'store_failed', offset: stored, parts, error: failed.error } : { end, offset: stored, parts, error };
	};

	let onStop: (() => void) | undefined;
	const stopped = new Promise<Event>((resolve) => {
		onStop = () => resolve({ kind: 'stop' });
		if (stop?.aborted) onStop();
		else stop?.addEventListener('abort', onStop, { once: true });
	});
	const next = (): Promise<Event> => reader.read().then((result) => ({ kind: 'read', result }), (error: unknown) => ({ kind: 'broken', error }));
	let reading: Promise<Event> | null = null;
	let lastByteAt = Date.now();

	begin();
	try {
		for (;;) {
			if (failure) return await finish('store_failed');
			reading ??= next();
			const now = Date.now();
			const due = Math.min(lastByteAt + idleMs, held > 0 ? firstByteAt + partMs : Infinity);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const time = new Promise<Event>((resolve) => { timer = setTimeout(() => resolve({ kind: 'time' }), Math.max(0, due - now)); });
			const event = await Promise.race([reading, stopped, time]);
			clearTimeout(timer);

			if (event.kind === 'stop') return await finish('stopped');
			if (event.kind === 'time') {
				if (held > 0 && Date.now() >= firstByteAt + partMs && !(await seal())) return await finish('store_failed');
				if (Date.now() >= lastByteAt + idleMs) return await finish('idle');
				continue;
			}
			if (event.kind === 'broken') return await finish('cut', event.error);
			reading = null;
			if (event.result.done) return await finish(length !== null && partStart + held < limit ? 'cut' : 'complete');

			lastByteAt = Date.now();
			let bytes = event.result.value;
			if (partStart + held + bytes.length > limit) {
				await (stream as PartStream | null)?.drop();
				stream = null;
				held = 0;
				return await finish('overflow');
			}
			while (bytes.length > 0) {
				const take = Math.min(bytes.length, target - held);
				hold(bytes.subarray(0, take));
				bytes = bytes.subarray(take);
				if (held === target && !lastOfUnknown() && !(await seal())) return await finish('store_failed');
			}
			streamIfFast();
		}
	} finally {
		if (onStop) stop?.removeEventListener('abort', onStop);
		// The rest of a body nobody will store (after a complete one this does nothing)
		void reader.cancel().catch(() => undefined);
	}
}
