// Large files into R2 in parts (unit-tested in apps/media/test/multipart.test.ts).
//
// One R2 PUT holds at most 5 GiB, and a single-file rendition (stream.mp4) of a long video is larger.
// A file above MULTIPART_ABOVE goes through the Worker's outbound handler as an R2 multipart upload:
//   POST   http://<host>/<key>?uploads                         → { uploadId }
//   PUT    http://<host>/<key>?uploadId=…&partNumber=n          one part (Content-Length known)
//   POST   http://<host>/<key>?uploadId=…   { parts, size }     complete
//   DELETE http://<host>/<key>?uploadId=…                       abort (free in R2)
// Each step is retried on its own; a part that fails is sent again alone, never the whole file. When the
// upload finally fails it is aborted, so no parts are left behind (the Worker also aborts any upload it
// still has open for the job when the attempt ends).
//
// RollingUpload sends a file that is still being written the same way, part by part (disk.mjs says when).

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** R2: every part but the last at least 5 MiB, at most 5 GiB, all of one size; at most 10,000 parts. */
export const R2_PART_MIN_BYTES = 5 * MiB;
export const R2_PART_MAX_BYTES = 5 * GiB;
export const R2_MAX_PARTS = 10_000;

/**
 * Files above this go in parts. Below it one PUT is cheaper (one Class A operation, against create +
 * parts + complete) and the whole file is resent on a retry, which at 1 GiB is still quick.
 */
export const MULTIPART_ABOVE = 1 * GiB;
/**
 * Part size: large, so a long video costs a few Class A operations (a 2-hour 1080p stream.mp4 of
 * ~4.5 GB is 9 parts), and small enough that a failed part is quick to resend.
 */
export const PART_BYTES = 512 * MiB;

/**
 * Whether a file of `size` bytes goes in parts.
 * @param {number} size
 * @param {{ above?: number }} [o]
 */
export function usesMultipart(size, o = {}) {
	return size > (o.above ?? MULTIPART_ABOVE);
}

/**
 * The parts of a file: every one `partBytes` long but the last. The part size grows (whole MiB) only
 * when the file would need more than 10,000 parts (above ~5 TiB at 512 MiB, past R2's object limit).
 * @param {number} size
 * @param {{ partBytes?: number }} [o]
 * @returns {{ partBytes: number, parts: { partNumber: number, start: number, end: number }[] }}
 */
export function partPlan(size, o = {}) {
	if (!(Number.isSafeInteger(size) && size > 0)) throw new Error(`multipart: bad size ${size}`);
	let partBytes = o.partBytes ?? PART_BYTES;
	if (Math.ceil(size / partBytes) > R2_MAX_PARTS) partBytes = Math.ceil(size / R2_MAX_PARTS / MiB) * MiB;
	if (partBytes > R2_PART_MAX_BYTES) throw new Error(`multipart: ${size} bytes is past R2's object limit`);
	const parts = [];
	for (let start = 0, n = 1; start < size; start += partBytes, n++) parts.push({ partNumber: n, start, end: Math.min(size, start + partBytes) - 1 });
	return { partBytes, parts };
}

/**
 * The state of one multipart upload, as failure reports show it (TranscodeFailure.multipart).
 * @typedef {{ file: string, uploadId?: string, partBytes: number, parts: number, partsDone: number, bytes: number, state: 'creating' | 'create_failed' | 'uploading' | 'completing' | 'complete' | 'aborted' | 'abort_failed', failedPart?: number }} MultipartState
 */

/** What every upload in parts is given: where it goes, how a step is retried, who hears of its state. */
/** @typedef {{ host: string, key: string, label?: string, fetchFn?: typeof fetch, retrying: (what: string, fn: () => Promise<any>) => Promise<any>, onState?: (s: MultipartState) => void, partBytes?: number, log?: (msg: string, extra?: object) => void }} UploadOptions */

/** A part or a small whole file that takes longer than this is sent again. */
const SEND_TIMEOUT_MS = 10 * 60_000;

/** The steps of one multipart upload; its state goes to `onState` at every change. */
class MultipartUpload {
	/** @param {UploadOptions & { state: Pick<MultipartState, 'partBytes' | 'parts' | 'bytes'> }} o */
	constructor(o) {
		this.o = o;
		this.fetchFn = o.fetchFn ?? fetch;
		this.url = `http://${o.host}/${o.key}`;
		/** @type {MultipartState} */
		this.state = { file: o.label ?? o.key, partsDone: 0, state: 'creating', ...o.state };
		/** @type {{ partNumber: number, etag: string }[]} */
		this.uploaded = [];
	}

	emit() {
		this.o.onState?.({ ...this.state });
	}

	async answer(res, what) {
		if (res.ok) return res;
		const text = await res.text().catch(() => '');
		const error = new Error(`${what} HTTP ${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
		// The Worker answers 503 for a transient R2 failure; any other 4xx is not worth repeating
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) Object.assign(error, { fatal: true });
		throw error;
	}

	async create() {
		this.emit();
		const created = await this.o.retrying(`multipart create ${this.o.key}`, async () => (await this.answer(await this.fetchFn(`${this.url}?uploads`, { method: 'POST' }), 'multipart create')).json());
		if (!created || typeof created.uploadId !== 'string' || !created.uploadId) throw new Error('multipart create: no uploadId');
		this.state.uploadId = created.uploadId;
		this.q = `uploadId=${encodeURIComponent(created.uploadId)}`;
		this.state.state = 'uploading';
		this.emit();
	}

	/** One part; `request()` gives the body of each try. */
	async part(partNumber, length, request) {
		const part = await this.o.retrying(`multipart part ${partNumber}/${this.state.parts} ${this.o.key}`, async () => {
			const res = await this.fetchFn(`${this.url}?${this.q}&partNumber=${partNumber}`, { method: 'PUT', headers: { 'content-length': String(length) }, ...request() });
			return (await this.answer(res, `multipart part ${partNumber}`)).json();
		}).catch((error) => {
			this.state.failedPart = partNumber;
			throw error;
		});
		if (!part || part.partNumber !== partNumber || typeof part.etag !== 'string') {
			this.state.failedPart = partNumber;
			throw new Error(`multipart part ${partNumber}: bad answer`);
		}
		this.uploaded.push({ partNumber: part.partNumber, etag: part.etag });
		this.state.partsDone = this.uploaded.length;
		this.emit();
	}

	async complete(size) {
		this.state.state = 'completing';
		this.emit();
		// `size` lets the Worker tell a lost answer to an earlier complete from a real failure (idempotent)
		await this.o.retrying(`multipart complete ${this.o.key}`, async () => this.answer(await this.fetchFn(`${this.url}?${this.q}`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parts: this.uploaded, size }),
		}), 'multipart complete'));
		this.state.state = 'complete';
		this.emit();
	}

	/** Leaves no parts behind. */
	async abort() {
		if (!this.state.uploadId) {
			this.state.state = 'create_failed';
		} else {
			try {
				await this.o.retrying(`multipart abort ${this.o.key}`, async () => {
					const res = await this.fetchFn(`${this.url}?${this.q}`, { method: 'DELETE' });
					if (!res.ok && res.status !== 404) throw new Error(`multipart abort HTTP ${res.status}`);
				});
				this.state.state = 'aborted';
			} catch (abortError) {
				this.o.log?.('multipart abort failed (the Worker aborts it when the attempt ends)', { key: this.o.key, error: String(abortError?.message || abortError) });
				this.state.state = 'abort_failed';
			}
		}
		this.emit();
	}

	/** `fatal` only stopped a step's retries: the job itself is retried (a later attempt starts a new upload). */
	failure(error) {
		return Object.assign(error instanceof Error ? error : new Error(String(error)), { fatal: false, multipart: { ...this.state } });
	}
}

/**
 * Upload `file` (`size` bytes) to `http://<host>/<key>` in parts.
 *
 * `retrying(what, fn)` is the container's retry with backoff; it should give up at once on an error
 * marked `fatal: true` (a 4xx the Worker would answer the same way again). `onState` sees every
 * change (the failure report keeps the last one). Returns the byte count.
 * @param {UploadOptions & { file: string, size: number }} o
 */
export async function putMultipart(o) {
	const plan = partPlan(o.size, { partBytes: o.partBytes });
	const upload = new MultipartUpload({ ...o, state: { partBytes: plan.partBytes, parts: plan.parts.length, bytes: o.size } });
	try {
		await upload.create();
		for (const p of plan.parts) {
			await upload.part(p.partNumber, p.end - p.start + 1, () => ({ body: Readable.toWeb(createReadStream(o.file, { start: p.start, end: p.end })), duplex: 'half' }));
		}
		await upload.complete(o.size);
		return o.size;
	} catch (error) {
		await upload.abort();
		throw upload.failure(error);
	}
}

/**
 * Part size of a file sent while it is still being written: small, because up to two parts of every rendition
 * are in memory, and large enough that 24 hours of 1080p (~55 GB) are about 830 parts.
 */
export const ROLLING_PART_BYTES = 64 * MiB;

/**
 * A file that goes to `http://<host>/<key>` while it is written, front to back, and is never on disk: each full
 * part is sent and forgotten. One part is sent while the next one fills; a writer that is faster than the
 * storage waits in write(). The object exists only after finish(): until then nothing can be read of it, and
 * abort() leaves nothing behind. A file that fits one part is one plain PUT.
 */
export class RollingUpload {
	/** @param {UploadOptions} o */
	constructor(o) {
		this.o = o;
		this.partBytes = o.partBytes ?? ROLLING_PART_BYTES;
		/** @type {Uint8Array[]} */
		this.chunks = [];
		this.filled = 0;
		this.bytes = 0;
		this.upload = null;
		this.sending = Promise.resolve();
		this.over = false;
		this.stop = new globalThis.AbortController();
	}

	/** Appends `buf`, which must not change afterwards. */
	write(buf) {
		return this.#failing(() => this.#write(buf));
	}

	async #write(buf) {
		if (this.over) throw new Error(`${this.o.key}: written after its end`);
		for (let at = 0; at < buf.length; ) {
			// A full part leaves only once there is more to write: the last part is finish()'s
			if (this.filled === this.partBytes) await this.#send();
			const piece = buf.subarray(at, at + this.partBytes - this.filled);
			this.chunks.push(piece);
			this.filled += piece.length;
			this.bytes += piece.length;
			at += piece.length;
		}
	}

	async #send() {
		await this.sending;
		const { chunks, filled } = this;
		this.chunks = [];
		this.filled = 0;
		if (!this.upload) {
			this.upload = new MultipartUpload({ ...this.o, state: { partBytes: this.partBytes, parts: 0, bytes: 0 } });
			await this.upload.create();
		}
		const { upload } = this;
		const partNumber = ++upload.state.parts;
		upload.state.bytes = this.bytes;
		this.sending = upload.part(partNumber, filled, () => this.#body(chunks));
		// Heard at the next part or at the end; until then a failure of it is not an unhandled one
		this.sending.catch(() => undefined);
	}

	/** The body of one try. An aborted upload does not try again. */
	#body(chunks) {
		if (this.stop.signal.aborted) throw Object.assign(new Error('upload aborted'), { fatal: true });
		return { body: new globalThis.Blob(chunks), signal: globalThis.AbortSignal.any([this.stop.signal, globalThis.AbortSignal.timeout(SEND_TIMEOUT_MS)]) };
	}

	/** The object is whole and readable; its byte count. */
	finish() {
		return this.#failing(() => this.#finish());
	}

	async #finish() {
		this.over = true;
		if (!this.upload) {
			const { chunks, filled } = this;
			await this.o.retrying(`put ${this.o.key}`, async () => {
				const res = await (this.o.fetchFn ?? fetch)(`http://${this.o.host}/${this.o.key}`, { method: 'PUT', headers: { 'content-length': String(filled) }, ...this.#body(chunks) });
				if (!res.ok) throw new Error(`put ${this.o.key} HTTP ${res.status}`);
			});
			this.chunks = [];
			return this.bytes;
		}
		await this.#send();
		await this.sending;
		await this.upload.complete(this.bytes);
		return this.bytes;
	}

	/** Ends an upload that will not be finished; nothing when it is over. */
	async abort() {
		this.over = true;
		this.chunks = [];
		this.stop.abort();
		await this.sending.catch(() => undefined);
		if (this.upload && !['complete', 'aborted', 'abort_failed', 'create_failed'].includes(this.upload.state.state)) await this.upload.abort();
	}

	/** A failure of it is one of the storage, not of the encode (`storage`; windowed-encode.mjs onePassInstead). */
	async #failing(step) {
		try {
			return await step();
		} catch (error) {
			throw Object.assign(this.upload ? this.upload.failure(error) : error, { fatal: false, storage: true });
		}
	}
}
