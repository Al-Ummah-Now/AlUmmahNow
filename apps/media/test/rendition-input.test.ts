/** A rendition in R2 as FFmpeg's input (container/rendition-input.mjs): few reads, exact ranges, no silent short file. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openRendition } from '../container/rendition-input.mjs';

const file = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const PLAYLISTS = { '360p/index.m3u8': '#EXTM3U\n' };

function store(fail: (n: number) => boolean = () => false) {
	const reads: string[] = [];
	const fetchFn = (async (url: string, init: { headers: { range: string } }) => {
		reads.push(init.headers.range);
		if (fail(reads.length)) return new Response('busy', { status: 503 });
		assert.equal(url, 'http://rendition.internal/360p/stream.mp4');
		const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range)!;
		return new Response(file.subarray(Number(a), Number(b) + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/${file.length}` } });
	}) as unknown as typeof fetch;
	return { reads, fetchFn };
}
const open = (fetchFn: typeof fetch) => openRendition({ playlists: PLAYLISTS, sizes: { '360p/stream.mp4': file.length }, fetchFn, backoffMs: 1, blockBytes: 300 });
const get = async (url: string, range?: string) => {
	const res = await fetch(url, { headers: range ? { range } : {} });
	return { status: res.status, range: res.headers.get('content-range'), body: Buffer.from(await res.arrayBuffer()) };
};

describe('a rendition read from R2', () => {
	it('gives every byte range, one read of R2 per block however many segments are in it', async () => {
		const { reads, fetchFn } = store();
		const input = await open(fetchFn);
		try {
			for (let at = 0; at < file.length; at += 70) {
				const end = Math.min(at + 70, file.length) - 1;
				const part = await get(`${input.url}/360p/stream.mp4`, `bytes=${at}-${end}`);
				assert.equal(part.status, 206);
				assert.equal(part.range, `bytes ${at}-${end}/${file.length}`);
				assert.ok(part.body.equals(file.subarray(at, end + 1)));
			}
			assert.deepEqual(reads, ['bytes=0-299', 'bytes=300-599', 'bytes=600-899', 'bytes=900-999']);
			assert.ok((await get(`${input.url}/360p/stream.mp4`)).body.equals(file));
			assert.ok((await get(`${input.url}/360p/stream.mp4`, 'bytes=950-')).body.equals(file.subarray(950)));
			assert.equal((await get(`${input.url}/360p/index.m3u8`)).body.toString(), '#EXTM3U\n');
			assert.equal((await get(`${input.url}/360p/other.mp4`)).status, 404);
			assert.equal((await get(`${input.url}/360p/stream.mp4`, 'bytes=1000-1001')).status, 416);
			assert.equal(input.hadReadError(), null);
		} finally {
			input.close();
		}
	});

	it('reads a block again when the storage fails, and says so when it cannot', async () => {
		const some = store((n) => n <= 3);
		const input = await open(some.fetchFn);
		assert.ok((await get(`${input.url}/360p/stream.mp4`, 'bytes=0-9')).body.equals(file.subarray(0, 10)));
		assert.equal(input.hadReadError(), null);
		input.close();
		const none = await open(store(() => true).fetchFn);
		await assert.rejects(get(`${none.url}/360p/stream.mp4`, 'bytes=0-9'));
		assert.match(String(none.hadReadError()), /HTTP 503/);
		none.close();
	});
});
