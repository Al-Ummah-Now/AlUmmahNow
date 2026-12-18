/**
 * staging.internal serves a staged file whole, or joined from the parts a single-file rendition's
 * stream.mp4 above one PUT was uploaded in (api-videos prebuiltUploads.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fixedLength, joinedBody, stagedParts, stagedResponse } from '../src/staging';

class Bucket {
	store = new Map<string, Uint8Array>();
	gets = 0;
	async get(key: string) {
		const v = this.store.get(key);
		if (!v) return null;
		this.gets++;
		// Two chunks per object, as a stream reads
		const half = Math.floor(v.length / 2);
		const body = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(v.subarray(0, half));
				c.enqueue(v.subarray(half));
				c.close();
			},
		});
		return { key, size: v.length, body };
	}
	async list(o: { prefix?: string; cursor?: string; limit?: number }) {
		const keys = [...this.store.keys()].filter((k) => k.startsWith(o.prefix ?? '')).sort().reverse(); // any order: the reader sorts
		return { objects: keys.map((key) => ({ key, size: this.store.get(key)!.length })), truncated: false };
	}
}

const PREFIX = 'staging/v1/0123456789abcdef/';
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

describe('staged files', () => {
	it('serves a whole object as it is', async () => {
		const b = new Bucket();
		b.store.set(`${PREFIX}720p/index.m3u8`, bytes(5, 1));
		const res = await stagedResponse(b as never, PREFIX, `${PREFIX}720p/index.m3u8`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-length'), '5');
		assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes(5, 1));
	});

	it('joins the parts of a file in order, with the whole length', async () => {
		const b = new Bucket();
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00001`, bytes(8, 1));
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00002`, bytes(8, 2));
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00003`, bytes(3, 3));
		const res = await stagedResponse(b as never, PREFIX, `${PREFIX}720p/stream.mp4`);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('content-length'), '19');
		assert.deepEqual(new Uint8Array(await res.arrayBuffer()), Uint8Array.from([...bytes(8, 1), ...bytes(8, 2), ...bytes(3, 3)]));
	});

	it('a missing file, or parts with a gap, is not there', async () => {
		const b = new Bucket();
		assert.equal((await stagedResponse(b as never, PREFIX, `${PREFIX}720p/stream.mp4`)).status, 404);
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00001`, bytes(8, 1));
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00003`, bytes(3, 3));
		assert.equal(await stagedParts(b as never, PREFIX, '720p/stream.mp4'), null);
		assert.equal((await stagedResponse(b as never, PREFIX, `${PREFIX}720p/stream.mp4`)).status, 404);
	});

	it('a part replaced after the listing (another length) fails the body, never a file of another size', async () => {
		const b = new Bucket();
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00001`, bytes(8, 1));
		b.store.set(`${PREFIX}_parts/720p/stream.mp4/00002`, bytes(3, 2));
		const listed = b.list.bind(b);
		// The listing says 8 + 3; by the time the parts are read the second one is longer
		b.list = async (o) => {
			const page = await listed(o);
			b.store.set(`${PREFIX}_parts/720p/stream.mp4/00002`, bytes(5, 2));
			return page;
		};
		const res = await stagedResponse(b as never, PREFIX, `${PREFIX}720p/stream.mp4`);
		assert.equal(res.headers.get('content-length'), '11');
		await assert.rejects(res.arrayBuffer(), /longer/);
		const short = new Bucket();
		short.store.set('p1', bytes(3, 0));
		await assert.rejects(new Response(joinedBody(short as never, ['p1'], 4)).arrayBuffer(), /shorter/);
		assert.equal((await new Response(joinedBody(short as never, ['p1'], 3)).arrayBuffer()).byteLength, 3);
		await assert.rejects(new Response(joinedBody(short as never, ['p1', 'gone'], 3)).arrayBuffer(), /missing|longer/);
	});

	it('reads one part at a time, as the stream is read', async () => {
		const b = new Bucket();
		for (let i = 1; i <= 3; i++) b.store.set(`${PREFIX}_parts/a/stream.mp4/0000${i}`, bytes(4, i));
		const reader = joinedBody(b as never, [1, 2, 3].map((i) => `${PREFIX}_parts/a/stream.mp4/0000${i}`), 12).getReader();
		await reader.read();
		assert.equal(b.gets, 1);
		await reader.cancel();
	});

	it('pipes each part body into the fixed-length writable, never through a JS pull loop', async () => {
		// The Workers runtime pumps a native R2 body into a native FixedLengthStream outside JavaScript;
		// the join must hand each body to pipeTo (preventClose) and close the writable once, at the end.
		const b = new Bucket();
		for (let i = 1; i <= 3; i++) b.store.set(`k${i}`, bytes(4, i));
		const piped: Array<{ preventClose?: boolean }> = [];
		const get = b.get.bind(b);
		b.get = async (key: string) => {
			const obj = await get(key);
			if (!obj) return obj;
			const pipeTo = obj.body.pipeTo.bind(obj.body);
			obj.body.pipeTo = (dest: WritableStream<Uint8Array>, options?: StreamPipeOptions) => {
				piped.push({ preventClose: options?.preventClose });
				return pipeTo(dest, options);
			};
			return obj;
		};
		const out = new Uint8Array(await new Response(joinedBody(b as never, ['k1', 'k2', 'k3'], 12, fixedLength(12))).arrayBuffer());
		assert.deepEqual(out, Uint8Array.from([...bytes(4, 1), ...bytes(4, 2), ...bytes(4, 3)]));
		assert.deepEqual(piped, [{ preventClose: true }, { preventClose: true }, { preventClose: true }]);
	});
});
