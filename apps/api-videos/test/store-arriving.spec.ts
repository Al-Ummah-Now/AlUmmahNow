/** A PATCH body is stored while it arrives (docs/media-delivery/SLOW-UPLOADS.md): what a broken line keeps. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { originalPartKey, partsFromKeys } from '@al-ummah/shared-types';
import { bunnyPartStore, BunnyPartRefused } from '../src/lib/media/bunny-tus-store';
import { R2PartConflict, r2PartStore, r2UploadOffset } from '../src/lib/media/r2-tus';
import { partBytesFor, PART_BYTES, storeArriving, type ArrivingBody } from '../src/lib/media/store-arriving';

(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() { return new TransformStream(); }
};

const MB = 1_000_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class Bucket {
	store = new Map<string, Uint8Array>();
	streamed = 0;
	fail = 0;
	async put(key: string, value: ReadableStream | Uint8Array, options?: { onlyIf?: unknown }) {
		if (this.fail > 0) { this.fail--; throw new Error('R2 unavailable'); }
		if (value instanceof ReadableStream) this.streamed++;
		const bytes = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
		if (options?.onlyIf && this.store.has(key)) return null;
		this.store.set(key, bytes);
		return { key };
	}
	async list({ prefix }: { prefix: string }) {
		return { objects: [...this.store].filter(([key]) => key.startsWith(prefix)).map(([key, v]) => ({ key, size: v.length })), truncated: false };
	}
	whole() {
		const parts = partsFromKeys([...this.store].map(([key, v]) => ({ key, size: v.length })), 'v', 'u');
		return Buffer.concat(parts.map((p) => this.store.get(p.key)!));
	}
}

/** Chunks with a wait before each; then an end, a break or silence. */
function line(chunks: Uint8Array[], { every = 0, end = 'close' }: { every?: number; end?: 'close' | 'break' | 'silence' } = {}) {
	let i = 0;
	return new ReadableStream<Uint8Array>({
		async pull(c) {
			if (every) await sleep(every);
			if (i < chunks.length) return c.enqueue(chunks[i++]!);
			if (end === 'close') return c.close();
			if (end === 'break') return c.error(new Error('Network connection lost.'));
			await new Promise(() => {});
		},
	}, { highWaterMark: 0 });
}
const split = (data: Uint8Array, size: number) => Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size));
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function r2(bucket: Bucket, body: ReadableStream<Uint8Array>, length: number, more: Partial<ArrivingBody> = {}) {
	return storeArriving({ body, offset: 0, length, room: length, store: r2PartStore({ MEDIA_ORIGINALS: bucket as never }, { videoId: 'v', uploadKey: 'u' }), ...more });
}

describe('a body stored while it arrives', () => {
	it('a fast line writes few, large parts, and the file is the same', async () => {
		const bucket = new Bucket();
		const data = randomBytes(20 * MB);
		const arrival = await r2(bucket, line(split(data, 65_536)), data.length);
		assert.deepEqual([arrival.end, arrival.offset, arrival.parts], ['complete', data.length, 3]);
		assert.deepEqual([...bucket.store.values()].map((v) => v.length), [PART_BYTES, PART_BYTES, 4 * MB]);
		assert.ok(bucket.streamed > 0, 'written while they arrive');
		assert.equal(sha(bucket.whole()), sha(data));
	});

	for (const at of [1, 300_000, 9_500_000]) {
		it(`a break after ${at} bytes keeps all of them`, async () => {
			const bucket = new Bucket();
			const data = randomBytes(at);
			const arrival = await r2(bucket, line(split(data, 65_536), { end: 'break' }), 64 * MB);
			assert.deepEqual([arrival.end, arrival.offset], ['cut', at]);
			assert.equal(await r2UploadOffset({ MEDIA_ORIGINALS: bucket as never }, 'v', 'u'), at);
			assert.equal(sha(bucket.whole()), sha(data));
		});
	}

	it('a slow line stores by time, before the chunk is over', async () => {
		const bucket = new Bucket();
		const data = randomBytes(1000);
		const running = r2(bucket, line(split(data, 100), { every: 20 }), 1000, { partMs: 60 });
		await sleep(150);
		assert.ok(bucket.store.size >= 1 && bucket.whole().length < 1000, 'a crash now would keep these');
		assert.equal((await running).end, 'complete');
		assert.ok(bucket.store.size <= 6, `${bucket.store.size} parts`);
		assert.equal(sha(bucket.whole()), sha(data));
	});

	it('a line that turns slow in the middle of a part it began to write keeps the bytes', async () => {
		const bucket = new Bucket();
		const data = randomBytes(2 * MB);
		const arrival = await r2(bucket, line(split(data, 500_000), { end: 'silence' }), 8 * MB, { partMs: 80, idleMs: 200 });
		assert.deepEqual([arrival.end, arrival.offset], ['idle', data.length]);
		assert.equal(sha(bucket.whole()), sha(data));
	});

	it('another request takes over: what is held is stored first', async () => {
		const bucket = new Bucket();
		const stop = new AbortController();
		const running = r2(bucket, line([randomBytes(700)], { end: 'silence' }), 1000, { stop: stop.signal });
		await sleep(20);
		stop.abort();
		const arrival = await running;
		assert.deepEqual([arrival.end, arrival.offset, bucket.whole().length], ['stopped', 700, 700]);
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
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	/** Bunny: takes a PATCH at its offset; `keeps` says how much of a broken one it kept. */
	function bunny(keeps = 1) {
		const s = { data: Buffer.alloc(0), patches: [] as number[], heads: 0, status: 204 };
		const request = async (method: string, headers: Record<string, string>, body?: ReadableStream<Uint8Array> | Uint8Array) => {
			if (method === 'HEAD') { s.heads++; return new Response(null, { status: 200, headers: { 'Upload-Offset': String(s.data.length) } }); }
			if (s.status !== 204) return new Response('no', { status: s.status });
			if (Number(headers['Upload-Offset']) !== s.data.length) return new Response(null, { status: 409 });
			const got: Uint8Array[] = [];
			try {
				if (body instanceof Uint8Array) got.push(body.slice());
				else for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) got.push(chunk.slice());
			} catch (error) {
				const all = Buffer.concat(got);
				s.data = Buffer.concat([s.data, all.subarray(0, Math.floor(all.length * keeps))]);
				throw error;
			}
			s.patches.push(Buffer.concat(got).length);
			s.data = Buffer.concat([s.data, ...got]);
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
		it(`a break in the middle keeps every byte, when Bunny kept ${keeps * 100}% of the broken PATCH`, async () => {
			const b = bunny(keeps);
			const bucket = new Bucket();
			const data = randomBytes(2 * MB);
			const arrival = await send(b, bucket, line(split(data, 65_536), { end: 'break' }), 5 * MB);
			assert.deepEqual([arrival.end, arrival.offset], ['cut', data.length]);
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
