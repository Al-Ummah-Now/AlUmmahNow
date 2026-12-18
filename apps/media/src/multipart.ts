/**
 * R2 multipart uploads for the container (Transcoder's media and mp4 outbound handlers; the container's
 * side is container/multipart.mjs). One R2 PUT holds at most 5 GiB, and a single-file rendition of a
 * long video is larger, so a file above the container's threshold goes up in parts:
 *
 *   POST   <key>?uploads                              → 200 { uploadId }
 *   PUT    <key>?uploadId=…&partNumber=n (length)     → 200 { partNumber, etag }
 *   POST   <key>?uploadId=…  { parts, size }          → 201 { size }
 *   DELETE <key>?uploadId=…                           → 204 (abort; free in R2)
 *
 * A transient R2 failure answers 503 + Retry-After (the container retries that step alone); a request
 * that can never work answers 4xx. Every upload opened is recorded with the job (`MultipartTracker`),
 * so one a dead container never completed or aborted is aborted when the attempt ends.
 */
import { isTransientStorageError, storageErrorCode } from '@al-ummah/shared-types';
import { errorText, log } from './env';
import { fixedLength } from './staging';
import { oneAtATime, UploadBusy, uploadOptions, UPLOAD_RETRY_AFTER_SECONDS } from './uploads';

/** R2: at most 10,000 parts, each at most 5 GiB; every part but the last at least 5 MiB. */
export const MAX_PARTS = 10_000;
export const MAX_PART_BYTES = 5 * 1024 ** 3;

/** An open multipart upload of the job, kept so the attempt's end can abort it. */
export interface OpenUpload {
	key: string;
	uploadId: string;
	at: number;
}

/** Records the uploads a job opens and closes (the Transcoder Durable Object). */
export interface MultipartTracker {
	opened(key: string, uploadId: string): Promise<void>;
	closed(key: string, uploadId: string): Promise<void>;
}

type MultipartBucket = Pick<R2Bucket, 'createMultipartUpload' | 'resumeMultipartUpload' | 'head'>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const busy = () => new Response('storage_busy', { status: 503, headers: { 'Retry-After': String(UPLOAD_RETRY_AFTER_SECONDS) } });

/** Whether a request is one of the multipart steps (else it is a plain PUT). */
export function isMultipartRequest(url: URL): boolean {
	return url.searchParams.has('uploads') || url.searchParams.has('uploadId');
}

/** A transient failure answers 503 (the container retries); anything else is thrown (an error line). */
function transient(error: unknown, key: string, step: string): Response {
	if (!isTransientStorageError(error)) throw error;
	log.warn('[Transcoder] R2 multipart step failed; the container retries', { key, step, code: storageErrorCode(error) ?? 'network', error: errorText(error) });
	return busy();
}

/** The parts a complete names: 1…n in order, each with an etag. Null when malformed. */
export function completeParts(body: unknown): { parts: R2UploadedPart[]; size: number } | null {
	const b = body as { parts?: unknown; size?: unknown } | null;
	if (!b || !Array.isArray(b.parts) || b.parts.length < 1 || b.parts.length > MAX_PARTS) return null;
	if (!(typeof b.size === 'number' && Number.isSafeInteger(b.size) && b.size > 0)) return null;
	const parts: R2UploadedPart[] = [];
	for (let i = 0; i < b.parts.length; i++) {
		const p = b.parts[i] as { partNumber?: unknown; etag?: unknown } | null;
		if (!p || p.partNumber !== i + 1 || typeof p.etag !== 'string' || !p.etag || p.etag.length > 200) return null;
		parts.push({ partNumber: p.partNumber, etag: p.etag });
	}
	return { parts, size: b.size };
}

/**
 * Answer one multipart step for `key` (already checked to be the job's). `req.url` carries the step.
 */
export async function answerMultipart(bucket: MultipartBucket, key: string, req: Request, tracker?: MultipartTracker): Promise<Response> {
	const url = new URL(req.url);
	const uploadId = url.searchParams.get('uploadId');

	if (req.method === 'POST' && url.searchParams.has('uploads')) {
		let upload: R2MultipartUpload;
		try {
			upload = await bucket.createMultipartUpload(key, uploadOptions(key));
		} catch (error) {
			return transient(error, key, 'create');
		}
		// Recorded before the container hears of it: an upload it never finishes is still aborted
		await tracker?.opened(key, upload.uploadId);
		return json({ uploadId: upload.uploadId });
	}

	if (!uploadId || uploadId.length > 1024) return new Response('uploadId', { status: 400 });
	const upload = bucket.resumeMultipartUpload(key, uploadId);

	if (req.method === 'PUT') {
		const partNumber = Number(url.searchParams.get('partNumber'));
		if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) return new Response('partNumber', { status: 400 });
		const length = Number(req.headers.get('content-length'));
		if (!req.body || !Number.isSafeInteger(length) || length < 1) return new Response('length required', { status: 411 });
		if (length > MAX_PART_BYTES) return new Response('part too large', { status: 413 });
		try {
			// A retried part never overlaps the try it replaces (as for whole-object PUTs, uploads.ts)
			const part = await oneAtATime(`${key}#${uploadId}#${partNumber}`, async () => {
				// Streamed with its length known (R2 needs it): a part is hundreds of MB, a Worker holds 128
				const { readable, writable } = fixedLength(length);
				const stop = new AbortController();
				const piping = req.body!.pipeTo(writable, { signal: stop.signal }).then(() => undefined, (error: unknown) => ({ error }));
				const stored = await upload.uploadPart(partNumber, readable).then((value) => ({ value }), (error: unknown) => ({ error }));
				if ('error' in stored) {
					stop.abort(stored.error);
					if (!readable.locked) void readable.cancel(stored.error).catch(() => undefined);
					await Promise.race([piping, new Promise((resolve) => setTimeout(resolve, 5_000))]);
					throw stored.error;
				}
				const piped = await piping;
				if (piped) throw piped.error;
				return stored.value;
			});
			return json({ partNumber: part.partNumber, etag: part.etag });
		} catch (error) {
			if (error instanceof UploadBusy) return busy();
			return transient(error, key, `part ${partNumber}`);
		}
	}

	if (req.method === 'POST') {
		const body = completeParts(await req.json().catch(() => null));
		if (!body) return new Response('parts', { status: 400 });
		try {
			await upload.complete(body.parts);
		} catch (error) {
			// The answer to an earlier complete was lost and the container sent it again: the object is
			// there, whole. Anything else is a real failure.
			const head = await bucket.head(key).catch(() => null);
			if (!(head && head.size === body.size && Date.now() - head.uploaded.getTime() < 60 * 60_000)) return transient(error, key, 'complete');
		}
		await tracker?.closed(key, uploadId);
		return json({ size: body.size }, 201);
	}

	if (req.method === 'DELETE') {
		try {
			await upload.abort();
		} catch (error) {
			// Already completed or aborted, or never existed: nothing left to abort
			if (isTransientStorageError(error)) return transient(error, key, 'abort');
		}
		await tracker?.closed(key, uploadId);
		return new Response(null, { status: 204 });
	}

	return new Response('method', { status: 405 });
}

/**
 * Abort every upload still open (the attempt ended: failed, cancelled, superseded or even ready with a
 * stray one). Abort is free in R2; an upload already completed or gone just fails, which is fine.
 * Returns how many were aborted.
 */
export async function abortOpenUploads(bucketOf: (key: string) => Pick<R2Bucket, 'resumeMultipartUpload'>, open: OpenUpload[]): Promise<number> {
	let aborted = 0;
	for (const u of open) {
		try {
			await bucketOf(u.key).resumeMultipartUpload(u.key, u.uploadId).abort();
			aborted++;
		} catch {
			// Already completed or aborted by the container: nothing left to drop
		}
	}
	return aborted;
}
