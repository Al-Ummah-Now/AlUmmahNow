/** Container uploads into R2 (Transcoder's media and mp4 outbound handlers). */
import { isTransientStorageError, mediaCacheControl, mediaContentType, storageErrorCode, tenantMap } from '@al-ummah/shared-types';
import { errorText, log } from './env';

/** The container waits at least this long before it sends the PUT again (it backs off 1 s, 2 s, 4 s …). */
export const UPLOAD_RETRY_AFTER_SECONDS = 1;

/**
 * PUTs in flight per key in this isolate. A PUT for a key waits until the previous one for the same
 * key has settled: two writes of one object at once are what R2 refuses with 10058 ("Reduce your
 * concurrent request rate for the same object"), and that is how a container retry used to land
 * while the try it replaced was still being written (#2204).
 */
/** How long a failed write waits for the body copy to stop before it answers. */
const COPY_GRACE_MS = 5_000;

const inFlight = tenantMap<string, { until: number }>();
export class UploadBusy extends Error {
	override name = 'UploadBusy';
}

export async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const deadline = Date.now() + COPY_GRACE_MS;
	let active = inFlight.get(key);
	while (active && active.until > Date.now()) {
		if (Date.now() >= deadline) throw new UploadBusy();
		await new Promise((resolve) => setTimeout(resolve, 25));
		active = inFlight.get(key);
	}
	// Expire markers left behind by cancelled requests.
	const lease = { until: Date.now() + 5 * 60_000 };
	inFlight.set(key, lease);
	try {
		return await fn();
	} finally {
		if (inFlight.get(key) === lease) inFlight.delete(key);
	}
}

/** What every container upload is stored with: its content type and cache policy. */
export function uploadOptions(key: string): { httpMetadata: { contentType: string; cacheControl: string } } {
	return { httpMetadata: { contentType: mediaContentType(key), cacheControl: mediaCacheControl(key) } };
}

/**
 * Store a container upload. A body with a Content-Length is streamed into R2 (a Worker holds 128 MB,
 * and the progressive MP4 of a long video is larger); without one it is read whole. It returns only
 * once both the body and the R2 write have settled, so the container's retry never overlaps it.
 */
export async function storeUpload(bucket: R2Bucket, key: string, req: Request): Promise<void> {
	return oneAtATime(key, async () => {
		const options = uploadOptions(key);
		const length = Number(req.headers.get('content-length'));
		if (req.body && Number.isSafeInteger(length) && length > 0) {
			const { readable, writable } = new FixedLengthStream(length);
			// Answer only once the R2 write has settled: a failed body read must not answer while the write
			// is still running. A write that fails stops the copy; the copy then gets a short grace to end.
			const stop = new AbortController();
			const piping = req.body.pipeTo(writable, { signal: stop.signal }).then(() => undefined, (error: unknown) => ({ error }));
			const stored = await bucket.put(key, readable, options).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			if ('error' in stored) {
				stop.abort(stored.error);
				// A write that gave the body back unread: cancel it, so the copy's pending write ends too
				if (!readable.locked) void readable.cancel(stored.error).catch(() => undefined);
				await Promise.race([piping, new Promise((resolve) => setTimeout(resolve, COPY_GRACE_MS))]);
				throw stored.error;
			}
			const piped = await piping;
			if (piped) throw piped.error;
			if (!stored.value) throw new Error('R2 refused the upload');
			return;
		}
		await bucket.put(key, await req.arrayBuffer(), options);
	});
}

/**
 * The outbound handler's answer to a container PUT: 201 once stored. A transient R2 failure (10001
 * internal error, 10043 unavailable, 10058 same-object rate, a lost connection) answers 503 +
 * Retry-After and is a warning: the container retries the PUT (container/server.mjs `retrying`),
 * and when it gives up the transcode fails and the failure path reports it as an error. Anything
 * else is a real fault and is thrown (an error line).
 */
export async function answerUpload(bucket: R2Bucket, key: string, req: Request): Promise<Response> {
	try {
		await storeUpload(bucket, key, req);
		return new Response(null, { status: 201 });
	} catch (error) {
		if (error instanceof UploadBusy) {
			return new Response('storage_busy', { status: 503, headers: { 'Retry-After': String(UPLOAD_RETRY_AFTER_SECONDS) } });
		}
		if (!isTransientStorageError(error)) throw error;
		log.warn('[Transcoder] R2 write failed; the container retries', { key, code: storageErrorCode(error) ?? 'network', error: errorText(error) });
		return new Response('storage_busy', { status: 503, headers: { 'Retry-After': String(UPLOAD_RETRY_AFTER_SECONDS) } });
	}
}
