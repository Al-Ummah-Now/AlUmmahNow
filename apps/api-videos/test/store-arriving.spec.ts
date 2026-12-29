/** How a PATCH body is stored (docs/media-delivery/SLOW-UPLOADS.md): in parts, held until the store has them. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { originalPartKey, partsFromKeys } from '@al-ummah/shared-types';
import { bunnyPartStore, BunnyPartRefused } from '../src/lib/media/bunny-tus-store';
import { MIN_TUS_CHUNK_BYTES, newPartMemory, R2PartConflict, r2PartStore, r2UploadOffset, readParts, type PartMemory } from '../src/lib/media/r2-tus';
import { partBytesFor, PART_BYTES, storeArriving, type ArrivingBody } from '../src/lib/media/store-arriving';

const MB = 1_000_000;

class Bucket {
	store = new Map<string, Uint8Array>();
	fail = 0;
	async put(key: string, value: Uint8Array, options?: { onlyIf?: unknown }) {
		if (this.fail > 0) { this.fail--; throw new Error('R2 unavailable'); }
		if (options?.onlyIf && this.store.has(key)) return null;
		this.store.set(key, value.slice());
		return { key };
	}
	async get(key: string) {
		const bytes = this.store.get(key);
		return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
	}
	async delete(keys: string[]) { for (const key of keys) this.store.delete(key); }
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.store].filter(([key]) => key.startsWith(prefix)).map(([key, v]) => ({ key, size: v.length })), truncated: false };
	}
	whole() {
		const parts = partsFromKeys([...this.store].map(([key, v]) => ({ key, size: v.length })), 'v', 'u');
		return Buffer.concat(parts.map((p) => this.store.get(p.key)!));
	}
}

/** Chunks, then an end or a break. */
function line(chunks: Uint8Array[], end: 'close' | 'break' = 'close') {
	let i = 0;
	return new ReadableStream<Uint8Array>({
		pull(c) {
			if (i < chunks.length) return c.enqueue(chunks[i++]!);
			if (end === 'close') c.close();
			else c.error(new Error('Network connection lost.'));
		},
	}, { highWaterMark: 0 });
}
const split = (data: Uint8Array, size: number) => Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function r2(bucket: Bucket, body: ReadableStream<Uint8Array>, length: number, more: Partial<ArrivingBody> = {}) {
	return storeArriving({ body, offset: 0, length, room: length, store: r2PartStore({ MEDIA_ORIGINALS: bucket as never }, { videoId: 'v', uploadKey: 'u' }), ...more });
}

describe('a body stored in parts', () => {
	it('a large piece is a few large parts, and the file is the same', async () => {
		const bucket = new Bucket();
		const data = randomBytes(20 * MB);
		const arrival = await r2(bucket, line(split(data, 65_536)), data.length);
		assert.deepEqual([arrival.end, arrival.offset, arrival.parts], ['complete', data.length, 3]);
		assert.deepEqual([...bucket.store.values()].map((v) => v.length), [PART_BYTES, PART_BYTES, 4 * MB]);
		assert.equal(sha(bucket.whole()), sha(data));
	});

	it('a body that ends early keeps its whole parts, and HEAD says so', async () => {
		const bucket = new Bucket();
		const data = randomBytes(9_500_000);
		const arrival = await r2(bucket, line(split(data, 65_536), 'break'), 64 * MB);
		assert.deepEqual([arrival.end, arrival.offset], ['cut', PART_BYTES]);
		assert.equal(await r2UploadOffset({ MEDIA_ORIGINALS: bucket as never }, 'v', 'u'), PART_BYTES);
	});

	it('tries a part again while it holds the bytes; gives up after three and stores nothing behind the gap', async () => {
		const bucket = new Bucket();
		bucket.fail = 1;
		assert.equal((await r2(bucket, line([randomBytes(500)]), 500)).end, 'complete');
		const down = new Bucket();
		down.fail = 99;
		const arrival = await r2(down, line(split(randomBytes(500), 100)), 500, { partBytes: 100 });
		assert.deepEqual([arrival.end, arrival.offset, down.store.size], ['store_failed', 0, 0]);
	});

	it('never writes over a part that is there', async () => {
		const bucket = new Bucket();
		const first = randomBytes(300);
		bucket.store.set(originalPartKey('v', 'u', 0), first);
		const arrival = await r2(bucket, line([randomBytes(500)]), 500);
		assert.equal(arrival.end, 'store_failed');
		assert.ok(arrival.error instanceof R2PartConflict);
		assert.deepEqual(bucket.whole(), first);
	});

	it('a body longer than it said, or longer than its room, is refused', async () => {
		assert.equal((await r2(new Bucket(), line([randomBytes(600)]), 500)).end, 'overflow');
		const bucket = new Bucket();
		const arrival = await r2(bucket, line(split(randomBytes(600), 100)), 500, { length: null, partBytes: 100 });
		assert.equal(arrival.end, 'overflow');
		assert.ok(arrival.offset < 500, 'the file is never complete');
	});

	it('uploads that share an isolate share its memory', () => {
		assert.equal(partBytesFor(1), PART_BYTES);
		assert.equal(partBytesFor(6), PART_BYTES);
		assert.equal(partBytesFor(24), 2 * MB);
		assert.equal(partBytesFor(500), MB);
	});
});

describe('an upload Bunny takes', () => {
	/** Bunny: takes a PATCH at its offset. `breaks` PATCHes lose their connection, after `keeps` of their bytes arrived. */
	function bunny({ breaks = 0, keeps = 1 } = {}) {
		const s = { data: Buffer.alloc(0), patches: [] as number[], heads: 0, status: 204 };
		const request = async (method: string, headers: Record<string, string>, body?: Uint8Array) => {
			if (method === 'HEAD') { s.heads++; return new Response(null, { status: 200, headers: { 'Upload-Offset': String(s.data.length) } }); }
			if (s.status !== 204) return new Response('no', { status: s.status });
			if (Number(headers['Upload-Offset']) !== s.data.length) return new Response(null, { status: 409 });
			const broken = breaks-- > 0;
			s.data = Buffer.concat([s.data, body!.subarray(0, broken ? Math.floor(body!.length * keeps) : body!.length)]);
			if (broken) throw new Error('Network connection lost.');
			s.patches.push(body!.length);
			return new Response(null, { status: 204, headers: { 'Upload-Offset': String(s.data.length) } });
		};
		return { s, request };
	}
	const send = (b: ReturnType<typeof bunny>, bucket: Bucket, body: ReadableStream<Uint8Array>, length: number, more: Partial<ArrivingBody> = {}) =>
		storeArriving({ body, offset: 0, length, room: length, store: bunnyPartStore({ request: b.request, fileSize: length, copy: { env: { MEDIA_ORIGINALS: bucket as never }, videoId: 'v', uploadKey: 'u' } }), ...more });

	it('a 5 MB piece on a fast line stays one PATCH, with a copy', async () => {
		const b = bunny();
		const bucket = new Bucket();
		const data = randomBytes(5 * 1024 * 1024);
		assert.equal((await send(b, bucket, line(split(data, 65_536)), data.length)).end, 'complete');
		assert.deepEqual(b.s.patches, [data.length]);
		assert.equal(sha(b.s.data), sha(data));
		assert.equal(sha(bucket.whole()), sha(data));
	});

	for (const keeps of [0, 0.5, 1]) {
		it(`a lost connection to Bunny costs the client nothing, when Bunny kept ${keeps * 100}% of that PATCH`, async () => {
			const b = bunny({ breaks: 1, keeps });
			const bucket = new Bucket();
			const data = randomBytes(2 * MB);
			const arrival = await send(b, bucket, line(split(data, 65_536)), data.length);
			assert.deepEqual([arrival.end, arrival.offset], ['complete', data.length]);
			assert.equal(b.s.heads, 1);
			assert.equal(sha(b.s.data), sha(data));
			assert.equal(sha(bucket.whole()), sha(data));
		});
	}

	it('says what Bunny answered; a lost copy does not fail the upload', async () => {
		const b = bunny();
		b.s.status = 401;
		const refused = await send(b, new Bucket(), line([randomBytes(100)]), 100);
		assert.equal((refused.error as BunnyPartRefused).status, 401);
		const bucket = new Bucket();
		bucket.fail = 99;
		assert.equal((await send(bunny(), bucket, line([randomBytes(100)]), 100)).end, 'complete');
	});
});

/**
 * The bucket for a file too large to hold: the bytes at an offset are known, so only sizes are kept and what is written
 * is compared. Counts what the upload costs.
 */
class PatternBucket {
	sizes = new Map<string, number>();
	count = { put: 0, get: 0, list: 0 };
	failGet = false;
	private static block = randomBytes(1_000_003);
	static at(offset: number, size: number) {
		const out = Buffer.alloc(size);
		for (let done = 0; done < size;) {
			const from = (offset + done) % this.block.length;
			done += this.block.copy(out, done, from, Math.min(this.block.length, from + size - done));
		}
		return out;
	}
	private offset = (key: string) => Number(key.split('/').pop());
	async put(key: string, bytes: Uint8Array, options?: { onlyIf?: unknown }) {
		this.count.put++;
		if (options?.onlyIf && this.sizes.has(key)) return null;
		assert.equal(Buffer.compare(bytes, PatternBucket.at(this.offset(key), bytes.length)), 0, `wrong bytes at ${key}`);
		this.sizes.set(key, bytes.length);
		return { key };
	}
	async get(key: string) {
		this.count.get++;
		if (this.failGet) throw new Error('R2 unavailable');
		return { arrayBuffer: async () => new Uint8Array(PatternBucket.at(this.offset(key), this.sizes.get(key)!)).buffer };
	}
	async delete(keys: string[]) { for (const key of keys) this.sizes.delete(key); }
	async list({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit: number }) {
		this.count.list++;
		const all = [...this.sizes].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
		const from = Number(cursor ?? 0);
		return { objects: all.slice(from, from + limit).map(([key, size]) => ({ key, size })), truncated: from + limit < all.length, cursor: String(from + limit) };
	}
}

describe('small pieces', () => {
	const pieces = async (bucket: PatternBucket, memory: PartMemory, from: number, n: number, size = MIN_TUS_CHUNK_BYTES) => {
		const store = r2PartStore({ MEDIA_ORIGINALS: bucket as never }, { videoId: 'v', uploadKey: 'u', memory });
		for (let i = 0; i < n; i++) await store.put(from + i * size, PatternBucket.at(from + i * size, size));
		return from + n * size;
	};
	const offset = (bucket: PatternBucket) => r2UploadOffset({ MEDIA_ORIGINALS: bucket as never }, 'v', 'u');

	it('32,000 pieces of 64 KB (2 GB) end as a few hundred parts, and no piece lists them', async (t) => {
		const bucket = new PatternBucket();
		const end = await pieces(bucket, newPartMemory(), 0, 32_000);
		t.diagnostic(JSON.stringify({ parts: bucket.sizes.size, ...bucket.count }));
		assert.ok(bucket.sizes.size <= 400, `${bucket.sizes.size} parts`);
		assert.equal(bucket.count.list, 0);
		assert.ok(bucket.count.put <= 32_000 * 1.01, `${bucket.count.put} writes`);
		assert.equal(await offset(bucket), end);
	});

	it('a new gate reads the parts once and goes on joining', async () => {
		const bucket = new PatternBucket();
		let end = 0;
		for (let gate = 0; gate < 10; gate++) end = await pieces(bucket, newPartMemory(), end, 50);
		assert.equal(bucket.count.list, 9);
		assert.ok(bucket.sizes.size <= 130, `${bucket.sizes.size} parts`);
		assert.equal(await offset(bucket), end);
	});

	it('parts that cannot be joined stay, and the upload goes on', async () => {
		const bucket = new PatternBucket();
		bucket.failGet = true;
		const end = await pieces(bucket, newPartMemory(), 0, 200);
		assert.equal(bucket.sizes.size, 200);
		assert.equal(await offset(bucket), end);
	});

	it('a join that ended before the small parts were removed is a complete upload', async () => {
		const bucket = new PatternBucket();
		bucket.delete = async () => { throw new Error('R2 unavailable'); };
		const memory = newPartMemory();
		const end = await pieces(bucket, memory, 0, 150);
		assert.equal(await offset(bucket), end);
		assert.equal(await readParts({ MEDIA_ORIGINALS: bucket as never }, 'v', 'u', memory), end);
		assert.equal(await pieces(bucket, memory, end, 1), await offset(bucket));
	});

	it('pieces of 5 MB are written once', async () => {
		const bucket = new PatternBucket();
		await pieces(bucket, newPartMemory(), 0, 40, 5 * 1024 * 1024);
		assert.deepEqual([bucket.sizes.size, bucket.count.put, bucket.count.get], [40, 40, 0]);
	});
});
