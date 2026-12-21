/**
 * The upload as we kept it (al-ummah-now-media-originals; docs/media-delivery/ORIGINALS.md), served to
 * the container's Range requests by virtual concatenation of the per-PATCH parts. Nothing is copied.
 */
import { originalManifestKey, originalPrefix, partsCover, partsFromKeys, planOriginalRange, withStorageRetry, type OriginalManifest, type OriginalPart, tenantMap } from '@al-ummah/shared-types';
import { log, type Env } from './env';

/** Parts by upload (a finished upload's parts never change; a re-upload is another upload id). */
type OriginalIndex = { uploadId: string; size: number; parts: OriginalPart[] };
const index = tenantMap<string, OriginalIndex>();

/** The original's parts, or null when there is no complete original (then Bunny is the source). */
export async function originalIndex(env: Pick<Env, 'MEDIA_ORIGINALS'>, videoId: string, uploadId?: string): Promise<OriginalIndex | null> {
	const bucket = env.MEDIA_ORIGINALS;
	if (!bucket) return null;
	// Read every time: it names the upload that counts now
	const m = await withStorageRetry('get', () => bucket.get(originalManifestKey(videoId)));
	if (!m) return null;
	const manifest = (await m.json()) as OriginalManifest;
	if (uploadId && manifest.uploadId !== uploadId) return null;
	const key = `${videoId}/${manifest.uploadId}/${manifest.size}`;
	const hit = index.get(key);
	if (hit) return hit;
	const listedInManifest = manifest.partIndex;
	if (Array.isArray(listedInManifest) && listedInManifest.length === manifest.parts) {
		const parts = partsFromKeys(listedInManifest, videoId, manifest.uploadId);
		if (parts.length === manifest.parts && partsCover(parts, manifest.size).complete) {
			return { uploadId: manifest.uploadId, size: manifest.size, parts };
		}
	}
	const objects: { key: string; size: number }[] = [];
	let cursor: string | undefined;
	do {
		const page = await withStorageRetry('list', () => bucket.list({ prefix: `${originalPrefix(videoId)}${manifest.uploadId}/`, cursor, limit: 1000 }));
		for (const o of page.objects) objects.push({ key: o.key, size: o.size });
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	const parts = partsFromKeys(objects, videoId, manifest.uploadId);
	if (!partsCover(parts, manifest.size).complete) return null;
	const entry = { uploadId: manifest.uploadId, size: manifest.size, parts };
	index.set(key, entry);
	if (index.size > 100) index.delete(index.keys().next().value!);
	return entry;
}

/** Parse "bytes=a-b" (or "bytes=a-") against a size; the whole file when absent. */
export function parseRange(header: string | null, size: number): { start: number; end: number } | null {
	if (!header) return { start: 0, end: size - 1 };
	const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
	if (!m) return null;
	const start = Number(m[1]);
	const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
	return start <= end && start < size ? { start, end } : null;
}

/** True when an error during streaming indicates the HTTP client disconnected (e.g. FFmpeg Range seek). */
export function isClientDisconnectError(error: unknown, depth = 0): boolean {
	if (!error || depth > 3) return false;
	if (typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError') return true;
	const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
	if (/network connection lost/i.test(message)) return true;
	if (typeof error === 'object' && 'cause' in error && (error as { cause?: unknown }).cause) {
		return isClientDisconnectError((error as { cause?: unknown }).cause, depth + 1);
	}
	return false;
}

export function logOriginalFailure(
	rangeRead: boolean,
	signal: AbortSignal | undefined,
	stage: 'manifest' | 'part' | 'stream',
	error?: unknown,
) {
	const clientAborted = signal?.aborted === true || (stage === 'stream' && isClientDisconnectError(error));
	log[stage === 'stream' && clientAborted ? 'warn' : 'error']('[Transcoder] Kept original read failed', { rangeRead, clientAborted, stage });
}

/** 206 (or 200 for no Range) streaming the requested bytes from the parts in order. */
export async function serveOriginal(env: Pick<Env, 'MEDIA_ORIGINALS'>, videoId: string, rangeHeader: string | null, uploadId?: string, signal?: AbortSignal): Promise<Response | null> {
	const idx = await originalIndex(env, videoId, uploadId);
	if (!idx) return null;
	const range = parseRange(rangeHeader, idx.size);
	if (!range) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${idx.size}` } });
	const plan = planOriginalRange(idx.parts, range.start, range.end);
	const planned = plan.reduce((n, p) => n + (p.to - p.from + 1), 0);
	if (planned !== range.end - range.start + 1) return null;
	const bucket = env.MEDIA_ORIGINALS!;
	const { readable, writable } = new FixedLengthStream(planned);
	(async () => {
		let stage: 'part' | 'stream' = 'part';
		let failureLogged = false;
		const onAbort = () => {
			if (stage === 'stream' && !failureLogged) {
				failureLogged = true;
				logOriginalFailure(rangeHeader !== null, signal, stage);
			}
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			for (const p of plan) {
				stage = 'part';
				const obj = await withStorageRetry('get', () => bucket.get(p.key, { range: { offset: p.from, length: p.to - p.from + 1 } }));
				if (!obj) throw new Error(`part ${p.key} vanished`);
				stage = 'stream';
				if (signal?.aborted) onAbort();
				await obj.body.pipeTo(writable, { preventClose: true, preventAbort: true, signal });
			}
			// The consumer can observe EOF before the close promise resumes this pump.
			const closed = writable.close();
			signal?.removeEventListener('abort', onAbort);
			await closed;
		} catch (error) {
			signal?.removeEventListener('abort', onAbort);
			if (stage !== 'stream' || !failureLogged) {
				failureLogged = true;
				logOriginalFailure(rangeHeader !== null, signal, stage, error);
			}
			await writable.abort(error).catch(() => undefined);
		}
	})();
	const headers = new Headers({ 'content-type': 'application/octet-stream', 'content-length': String(planned), 'x-media-source': 'original', 'x-original-upload': idx.uploadId });
	if (rangeHeader) headers.set('content-range', `bytes ${range.start}-${range.end}/${idx.size}`);
	return new Response(readable, { status: rangeHeader ? 206 : 200, headers });
}
