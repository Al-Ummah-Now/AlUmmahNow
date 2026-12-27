// A finished rendition in R2 as an input for FFmpeg: a loopback server that reads stream.mp4 from
// rendition.internal in blocks (unit-tested in apps/media/test/rendition-input.test.ts). FFmpeg asks for one
// segment after the other; from blocks that is one read of R2 per BLOCK_BYTES and not per segment.
import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';

const BLOCK_BYTES = 8 * 1024 * 1024;
/** Two renditions side by side, each across the border of two blocks. */
const BLOCKS_KEPT = 6;
const TRIES = 6;

/**
 * @param {{ playlists: Record<string, string>, sizes: Record<string, number>, fetchFn?: typeof fetch, backoffMs?: number | null, blockBytes?: number }} o
 *   `playlists`: "360p/index.m3u8" → its text; `sizes`: "360p/stream.mp4" → its bytes
 */
export async function openRendition({ playlists, sizes, fetchFn = fetch, backoffMs = null, blockBytes = BLOCK_BYTES }) {
	let readError = null;
	const stop = new globalThis.AbortController();
	/** @type {Map<string, Promise<Buffer>>} */
	const blocks = new Map();

	const read = async (rel, start, end) => {
		for (let failures = 0; ; ) {
			try {
				const res = await fetchFn(`http://rendition.internal/${rel}`, { headers: { range: `bytes=${start}-${end}` }, signal: stop.signal });
				if (res.status !== 206 || res.headers.get('content-range') !== `bytes ${start}-${end}/${sizes[rel]}`) {
					await res.body?.cancel();
					throw new Error(`rendition ${rel} HTTP ${res.status}`);
				}
				const body = Buffer.from(await res.arrayBuffer());
				if (body.length !== end - start + 1) throw new Error(`rendition ${rel} ended early`);
				return body;
			} catch (error) {
				if (stop.signal.aborted || ++failures >= TRIES) throw error;
				await setTimeout(backoffMs ?? 1000 * 2 ** (failures - 1), undefined, { signal: stop.signal });
			}
		}
	};
	const block = (rel, index) => {
		const key = `${rel}#${index}`;
		const kept = blocks.get(key) ?? read(rel, index * blockBytes, Math.min(sizes[rel], (index + 1) * blockBytes) - 1);
		kept.catch(() => blocks.delete(key));
		// The one used last goes last
		blocks.delete(key);
		blocks.set(key, kept);
		if (blocks.size > BLOCKS_KEPT) blocks.delete(blocks.keys().next().value);
		return kept;
	};

	const server = createServer(async (req, res) => {
		const rel = decodeURIComponent((req.url ?? '').slice(1));
		if (req.method !== 'GET' && req.method !== 'HEAD') return void res.writeHead(405).end();
		if (Object.hasOwn(playlists, rel)) return void res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(playlists[rel]) }).end(req.method === 'HEAD' ? undefined : playlists[rel]);
		if (!Object.hasOwn(sizes, rel)) return void res.writeHead(404).end();
		const size = sizes[rel];
		const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
		const start = match ? Number(match[1]) : 0;
		const end = match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
		if ((req.headers.range && !match) || start > end) return void res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
		res.writeHead(match ? 206 : 200, { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Content-Length': end - start + 1, ...(match ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
		if (req.method === 'HEAD') return void res.end();
		let gone = false;
		let next = () => {};
		res.on('drain', () => next());
		res.once('close', () => { gone = true; next(); });
		try {
			for (let at = start; at <= end && !gone; ) {
				const index = Math.floor(at / blockBytes);
				const from = index * blockBytes;
				const piece = (await block(rel, index)).subarray(at - from, end + 1 - from);
				at += piece.length;
				if (!res.write(piece) && !gone) await new Promise((resolve) => { next = resolve; });
			}
			res.end();
		} catch (error) {
			// To FFmpeg this looks like a file that ends: whoever reads asks hadReadError() too
			if (!stop.signal.aborted) readError = error;
			res.destroy();
		}
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		hadReadError: () => readError,
		close() {
			stop.abort();
			server.close();
			server.closeAllConnections();
		},
	};
}
