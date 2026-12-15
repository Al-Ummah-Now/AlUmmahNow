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

/**
 * Upload `file` (`size` bytes) to `http://<host>/<key>` in parts.
 *
 * `retrying(what, fn)` is the container's retry with backoff; it should give up at once on an error
 * marked `fatal: true` (a 4xx the Worker would answer the same way again). `onState` sees every
 * change (the failure report keeps the last one). Returns the byte count.
 * @param {{ host: string, key: string, file: string, size: number, label?: string, fetchFn?: typeof fetch, retrying: (what: string, fn: () => Promise<any>) => Promise<any>, onState?: (s: MultipartState) => void, partBytes?: number, log?: (msg: string, extra?: object) => void }} o
 */
export async function putMultipart(o) {
	const fetchFn = o.fetchFn ?? fetch;
	const url = `http://${o.host}/${o.key}`;
	const plan = partPlan(o.size, { partBytes: o.partBytes });
	/** @type {MultipartState} */
	const state = { file: o.label ?? o.key, partBytes: plan.partBytes, parts: plan.parts.length, partsDone: 0, bytes: o.size, state: 'creating' };
	const emit = () => o.onState?.({ ...state });
	emit();
	const answer = async (res, what) => {
		if (res.ok) return res;
		const text = await res.text().catch(() => '');
		const error = new Error(`${what} HTTP ${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
		// The Worker answers 503 for a transient R2 failure; any other 4xx is not worth repeating
		if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) Object.assign(error, { fatal: true });
		throw error;
	};
	const step = o.retrying;

	/** @type {{ partNumber: number, etag: string }[]} */
	const uploaded = [];
	let q = '';
	try {
		const created = await step(`multipart create ${o.key}`, async () => (await answer(await fetchFn(`${url}?uploads`, { method: 'POST' }), 'multipart create')).json());
		if (!created || typeof created.uploadId !== 'string' || !created.uploadId) throw new Error('multipart create: no uploadId');
		state.uploadId = created.uploadId;
		q = `uploadId=${encodeURIComponent(created.uploadId)}`;
		state.state = 'uploading';
		emit();
		for (const p of plan.parts) {
			const length = p.end - p.start + 1;
			const part = await step(`multipart part ${p.partNumber}/${plan.parts.length} ${o.key}`, async () => {
				const body = Readable.toWeb(createReadStream(o.file, { start: p.start, end: p.end }));
				const res = await fetchFn(`${url}?${q}&partNumber=${p.partNumber}`, { method: 'PUT', body, headers: { 'content-length': String(length) }, duplex: 'half' });
				return (await answer(res, `multipart part ${p.partNumber}`)).json();
			}).catch((error) => {
				state.failedPart = p.partNumber;
				throw error;
			});
			if (!part || part.partNumber !== p.partNumber || typeof part.etag !== 'string') {
				state.failedPart = p.partNumber;
				throw new Error(`multipart part ${p.partNumber}: bad answer`);
			}
			uploaded.push({ partNumber: part.partNumber, etag: part.etag });
			state.partsDone = uploaded.length;
			emit();
		}
		state.state = 'completing';
		emit();
		// `size` lets the Worker tell a lost answer to an earlier complete from a real failure (idempotent)
		await step(`multipart complete ${o.key}`, async () => answer(await fetchFn(`${url}?${q}`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parts: uploaded, size: o.size }),
		}), 'multipart complete'));
		state.state = 'complete';
		emit();
		return o.size;
	} catch (error) {
		if (!state.uploadId) {
			state.state = 'create_failed';
		} else {
			try {
				await o.retrying(`multipart abort ${o.key}`, async () => {
					const res = await fetchFn(`${url}?${q}`, { method: 'DELETE' });
					if (!res.ok && res.status !== 404) throw new Error(`multipart abort HTTP ${res.status}`);
				});
				state.state = 'aborted';
			} catch (abortError) {
				o.log?.('multipart abort failed (the Worker aborts it when the attempt ends)', { key: o.key, error: String(abortError?.message || abortError) });
				state.state = 'abort_failed';
			}
		}
		emit();
		// `fatal` only stopped this step's retries: the job itself is retried (a later attempt starts a new upload)
		throw Object.assign(error instanceof Error ? error : new Error(String(error)), { fatal: false, multipart: { ...state } });
	}
}
