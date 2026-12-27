// FFmpeg can seek over HTTP, but a request like bytes=0- would otherwise read every R2
// part in one Worker invocation. Only this loopback server sees FFmpeg's requests.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout } from 'node:timers/promises';

const originalUrl = 'http://source.internal/original';
/** A Studio export: one object that never changes, no upload id to pin (server.mjs largeOriginal). */
const exportUrl = 'http://source.internal/src';
const rangeBytes = 64 * 1024 * 1024;

/**
 * Stream slices of a known, immutable original. If a slice drops, resume at the last byte yielded.
 * @param {{ size: number, uploadId?: string, file?: string }} original
 * @param {number} [start]
 * @param {number} [end]
 * @param {{ fetchRange?: typeof fetch, signal?: AbortSignal, backoffMs?: number, onError?: (error: any) => void }} [options]
 */
export async function* originalBytes({ size, uploadId, file }, start = 0, end = size - 1, { fetchRange = fetch, signal, backoffMs, onError } = {}) {
	let offset = start;
	let failures = 0;
	while (offset <= end) {
		const last = Math.min(offset + rangeBytes - 1, end);
		try {
			const res = await fetchRange(file === 'studio' ? exportUrl : originalUrl, { headers: { range: `bytes=${offset}-${last}`, ...(uploadId ? { 'x-original-upload': uploadId } : {}) }, signal });
			if (res.status !== 206 || res.headers.get('content-range') !== `bytes ${offset}-${last}/${size}` || !res.body) {
				await res.body?.cancel();
				throw new Error(`Original range unavailable (HTTP ${res.status})`);
			}
			for await (const bytes of res.body) {
				if (offset + bytes.byteLength > last + 1) throw new Error('Original range returned too many bytes');
				offset += bytes.byteLength;
				yield bytes;
			}
			if (offset !== last + 1) throw new Error('Original range ended early');
			failures = 0;
		} catch (error) {
			if (signal?.aborted) throw error;
			if (++failures >= 5) {
				onError?.(error);
				throw error;
			}
			await setTimeout(backoffMs ?? 1000 * 2 ** (failures - 1), undefined, { signal });
		}
	}
}

export async function openOriginalInput(original, options) {
	const { size } = original;
	let readError = null;
	const server = createServer(async (req, res) => {
		if (req.url !== '/source' || (req.method !== 'GET' && req.method !== 'HEAD')) {
			res.writeHead(404).end();
			return;
		}
		const range = req.headers.range;
		const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
		const start = match ? Number(match[1]) : 0;
		const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
		if ((range && !match) || start > end) {
			res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
			return;
		}
		res.writeHead(range ? 206 : 200, {
			'Accept-Ranges': 'bytes',
			'Content-Length': end - start + 1,
			'Content-Type': 'application/octet-stream',
			...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
		});
		if (req.method === 'HEAD') {
			res.end();
			return;
		}
		const abort = new globalThis.AbortController();
		res.once('close', () => abort.abort());
		try {
			await pipeline(Readable.from(originalBytes(original, start, end, { ...options, signal: abort.signal, onError: (error) => { readError = error; } })), res);
		} catch (error) {
			res.destroy(error);
		}
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	return {
		url: `http://127.0.0.1:${server.address().port}/source`,
		hadReadError: () => readError,
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}
