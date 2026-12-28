import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { originalManifestKey, originalPartKey, partsCover, partsFromKeys, planOriginalRange } from '@al-ummah/shared-types';
import { isClientDisconnectError, logOriginalFailure, parseRange, serveOriginal } from '../src/originals';
import { log } from '../src/env';
import { handleSourceRequest } from '../src/source-handler';

const VID = '0b3c2a1e-1111-2222-3333-444455556666';

// Workers' FixedLengthStream, for Node (length checks are the runtime's job)
(globalThis as Record<string, unknown>).FixedLengthStream ??= class {
	constructor() {
		return new TransformStream();
	}
};

/** Bucket fake with ranged gets and listings. */
function bucket(objects: Record<string, Uint8Array | string>) {
	const bytes = (v: Uint8Array | string) => (typeof v === 'string' ? new TextEncoder().encode(v) : v);
	return {
		async get(key: string, opts?: { range?: { offset: number; length: number } }) {
			const v = objects[key];
			if (v === undefined) return null;
			const b = bytes(v);
			const slice = opts?.range ? b.slice(opts.range.offset, opts.range.offset + opts.range.length) : b;
			return { body: new Response(slice).body!, json: async () => JSON.parse(new TextDecoder().decode(b)) };
		},
		async list(o: { prefix: string }) {
			return { objects: Object.keys(objects).filter((k) => k.startsWith(o.prefix)).sort().map((key) => ({ key, size: bytes(objects[key]!).length })), truncated: false };
		},
	};
}

describe('original parts', () => {
	it('sees overlaps (a resumed PATCH) as covered, and a gap as incomplete', () => {
		const parts = [{ key: 'a', offset: 0, size: 10 }, { key: 'b', offset: 8, size: 10 }, { key: 'c', offset: 18, size: 2 }];
		assert.deepEqual(partsCover(parts, 20), { complete: true });
		assert.deepEqual(partsCover([parts[0]!, parts[2]!], 20), { complete: false, firstGapAt: 10 });
		assert.deepEqual(partsCover([parts[0]!], 20), { complete: false, firstGapAt: 10 });
	});
	it('plans each byte once across overlapping parts', () => {
		const parts = [{ key: 'a', offset: 0, size: 10 }, { key: 'b', offset: 8, size: 10 }];
		assert.deepEqual(planOriginalRange(parts, 5, 14), [{ key: 'a', from: 5, to: 9 }, { key: 'b', from: 2, to: 6 }]);
		assert.deepEqual(planOriginalRange([{ key: 'a', offset: 0, size: 4 }, { key: 'c', offset: 6, size: 4 }], 0, 9), [{ key: 'a', from: 0, to: 3 }]);
	});
	it('reads part offsets from keys of one upload id only', () => {
		const objs = [
			{ key: originalPartKey(VID, 'up1', 5242880), size: 5 },
			{ key: originalPartKey(VID, 'up1', 0), size: 5 },
			{ key: originalPartKey(VID, 'up0', 0), size: 9 },
			{ key: originalManifestKey(VID), size: 1 },
		];
		assert.deepEqual(partsFromKeys(objs, VID, 'up1').map((p) => p.offset), [0, 5242880]);
	});
	it('parses Range headers', () => {
		assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
		assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
		assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 });
		assert.equal(parseRange('bytes=200-', 100), null);
		assert.deepEqual(parseRange(null, 100), { start: 0, end: 99 });
	});
});

describe('serving a kept original', () => {
	const objects = {
		[originalManifestKey(VID)]: JSON.stringify({ uploadId: 'up1', size: 12, parts: 2, completedAt: 'x' }),
		[originalPartKey(VID, 'up1', 0)]: 'abcdefgh',
		// Resumed at 6: overlaps "gh"
		[originalPartKey(VID, 'up1', 6)]: 'ghijkl',
	};
	for (const aborted of [false, true]) {
		it(`logs a failed part as an error with client disconnect = ${aborted}`, async (t) => {
			const store = bucket(objects);
			const read = store.get;
			const controller = new AbortController();
			store.get = async (key, opts) => {
				if (opts?.range) {
					if (aborted) controller.abort();
					throw new Error('broken part');
				}
				return read(key, opts);
			};
			const capture = t.mock.method(log, 'error', () => {});
			const warn = t.mock.method(log, 'warn', () => {});
			const response = await handleSourceRequest(new Request('https://media.test/original', {
				headers: { range: 'bytes=0-2', 'x-original-upload': 'up1' }, signal: controller.signal,
			}), { MEDIA_ORIGINALS: store } as never, VID);
			await assert.rejects(response.text());
			assert.equal(capture.mock.callCount(), 1);
			assert.equal(warn.mock.callCount(), 0);
			assert.deepEqual(capture.mock.calls[0]?.arguments[1], { rangeRead: true, clientAborted: aborted, stage: 'part' });
		});
	}
	it('keeps a manifest failure at error level after disconnect', async (t) => {
		const controller = new AbortController();
		const error = t.mock.method(log, 'error', () => {});
		const response = await handleSourceRequest(new Request('https://media.test/original', {
			headers: { range: 'bytes=0-2', 'x-original-upload': 'up1' }, signal: controller.signal,
		}), {} as never, VID, { serveOriginal: async () => { controller.abort(); throw new Error('broken manifest'); } });
		assert.equal(response.status, 500);
		assert.deepEqual(error.mock.calls[0]?.arguments[1], { rangeRead: true, clientAborted: true, stage: 'manifest' });
	});
	it('logs a mid-stream disconnect synchronously and only once', async (t) => {
		const controller = new AbortController();
		const warn = t.mock.method(log, 'warn', () => {});
		const error = t.mock.method(log, 'error', () => {});
		const store = bucket(objects);
		const get = store.get;
		store.get = async (key, opts) => {
			const part = await get(key, opts);
			if (part && opts?.range) part.body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); } });
			return part;
		};
		const response = await serveOriginal({ MEDIA_ORIGINALS: store as never }, VID, 'bytes=0-2', 'up1', controller.signal);
		const reader = response!.body!.getReader();
		await reader.read();
		controller.abort();
		assert.deepEqual(warn.mock.calls[0]?.arguments[1], { rangeRead: true, clientAborted: true, stage: 'stream' });
		await assert.rejects(reader.read());
		assert.equal(warn.mock.callCount(), 1);
		assert.equal(error.mock.callCount(), 0);
	});
	for (const disconnect of ['never', 'when the consumer sees the error', 'during writable abort']) {
		it(`logs one error for a broken R2 body; disconnect: ${disconnect}`, async (t) => {
			const controller = new AbortController();
			const warn = t.mock.method(log, 'warn', () => {});
			const error = t.mock.method(log, 'error', () => {});
			if (disconnect === 'during writable abort') {
				const abort = WritableStream.prototype.abort;
				t.mock.method(WritableStream.prototype, 'abort', function (this: WritableStream, reason: unknown) {
					controller.abort();
					return abort.call(this, reason);
				});
			}
			const store = bucket(objects);
			const get = store.get;
			store.get = async (key, opts) => {
				const part = await get(key, opts);
				if (part && opts?.range) {
					part.body = new ReadableStream({
						start(c) { c.enqueue(new Uint8Array([1])); },
						pull(c) { c.error(new Error('R2 body failed')); },
					});
				}
				return part;
			};
			const response = await serveOriginal({ MEDIA_ORIGINALS: store as never }, VID, 'bytes=0-2', 'up1', controller.signal);
			await assert.rejects(response!.text().catch(reason => {
				if (disconnect === 'when the consumer sees the error') controller.abort();
				throw reason;
			}), /R2 body failed/);
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(controller.signal.aborted, disconnect !== 'never');
			assert.equal(error.mock.callCount(), 1);
			assert.equal(warn.mock.callCount(), 0);
		});
	}
	it('ignores a disconnect after successful completion', async (t) => {
		const controller = new AbortController();
		const warn = t.mock.method(log, 'warn', () => {});
		const error = t.mock.method(log, 'error', () => {});
		const response = await serveOriginal({ MEDIA_ORIGINALS: bucket(objects) as never }, VID, 'bytes=0-2', 'up1', controller.signal);
		assert.equal(await response!.text(), 'abc');
		controller.abort();
		assert.equal(warn.mock.callCount(), 0);
		assert.equal(error.mock.callCount(), 0);
	});
	for (const [label, disconnectError] of [
		['Network connection lost.', new Error('Network connection lost.')],
		['AbortError', new DOMException('The operation was aborted.', 'AbortError')],
	] as const) {
		it(`classifies a mid-stream ${label} as clientAborted warn even when signal.aborted is false`, async (t) => {
			const controller = new AbortController();
			const warn = t.mock.method(log, 'warn', () => {});
			const error = t.mock.method(log, 'error', () => {});
			const store = bucket(objects);
			const get = store.get;
			store.get = async (key, opts) => {
				const part = await get(key, opts);
				if (part && opts?.range) {
					part.body = new ReadableStream({
						start(c) { c.enqueue(new Uint8Array([1])); },
						pull(c) { c.error(disconnectError); },
					});
				}
				return part;
			};
			const response = await serveOriginal({ MEDIA_ORIGINALS: store as never }, VID, 'bytes=0-2', 'up1', controller.signal);
			await assert.rejects(response!.text());
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(controller.signal.aborted, false);
			assert.equal(warn.mock.callCount(), 1);
			assert.equal(error.mock.callCount(), 0);
			assert.deepEqual(warn.mock.calls[0]?.arguments[1], { rangeRead: true, clientAborted: true, stage: 'stream' });
		});
	}
	it('still logs Network connection lost during part or manifest reads as error (not clientAborted)', async (t) => {
		const controller = new AbortController();
		const warn = t.mock.method(log, 'warn', () => {});
		const error = t.mock.method(log, 'error', () => {});
		logOriginalFailure(true, controller.signal, 'part', new Error('Network connection lost.'));
		logOriginalFailure(true, controller.signal, 'manifest', new Error('Network connection lost.'));
		assert.equal(warn.mock.callCount(), 0);
		assert.equal(error.mock.callCount(), 2);
		assert.deepEqual(error.mock.calls[0]?.arguments[1], { rangeRead: true, clientAborted: false, stage: 'part' });
		assert.deepEqual(error.mock.calls[1]?.arguments[1], { rangeRead: true, clientAborted: false, stage: 'manifest' });
	});
	it('recognizes client disconnect errors including wrapped causes, and rejects storage errors', () => {
		assert.equal(isClientDisconnectError(new Error('Network connection lost.')), true);
		assert.equal(isClientDisconnectError(new DOMException('aborted', 'AbortError')), true);
		assert.equal(isClientDisconnectError(new Error('pipe failed', { cause: new Error('Network connection lost.') })), true);
		assert.equal(isClientDisconnectError(new Error('get: We encountered an internal error. (10001)')), false);
		assert.equal(isClientDisconnectError(new Error('R2 body failed')), false);
		assert.equal(isClientDisconnectError(null), false);
	});
	it('streams a range across parts with the right headers', async () => {
		const res = await serveOriginal({ MEDIA_ORIGINALS: bucket(objects) as never }, VID, 'bytes=4-11');
		assert.equal(res!.status, 206);
		assert.equal(res!.headers.get('content-range'), 'bytes 4-11/12');
		assert.equal(res!.headers.get('x-media-source'), 'original');
		assert.equal(await res!.text(), 'efghijkl');
	});
	it('reads an original of thousands of small parts (an upload over a slow line)', async () => {
		const v = '7c3c2a1e-1111-2222-3333-444455556666';
		const parts = Array.from({ length: 3000 }, (_, i) => ({ key: originalPartKey(v, 'up1', i * 3), size: 3 }));
		const text = parts.map((_, i) => String(i % 1000).padStart(3, '0'));
		const store = {
			[originalManifestKey(v)]: JSON.stringify({ uploadId: 'up1', size: 9000, parts: 3000, completedAt: 'x', partIndex: parts }),
			...Object.fromEntries(parts.map((p, i) => [p.key, text[i]!])),
		};
		assert.equal(await (await serveOriginal({ MEDIA_ORIGINALS: bucket(store) as never }, v, null))!.text(), text.join(''));
	});
	it('reads verified parts from the manifest without listing R2', async () => {
		const v = '6b3c2a1e-1111-2222-3333-444455556666';
		const key = originalPartKey(v, 'up1', 0);
		const store = {
			[originalManifestKey(v)]: JSON.stringify({
				uploadId: 'up1', size: 6, parts: 1, completedAt: 'x',
				partIndex: [{ key, size: 6 }],
			}),
			[key]: 'hello!',
		};
		let listCalls = 0;
		const env = { MEDIA_ORIGINALS: {
			...bucket(store),
			async list() { listCalls++; throw new Error('unexpected list'); },
		} as never };
		const res = await serveOriginal(env, v, 'bytes=1-4');
		assert.equal(await res!.text(), 'ello');
		assert.equal(listCalls, 0);
	});
	it('serves the re-upload as soon as its manifest names it', async () => {
		const v = '3b3c2a1e-1111-2222-3333-444455556666';
		const manifest = (uploadId: string) => JSON.stringify({ uploadId, size: 6, parts: 1, completedAt: 'x' });
		const store: Record<string, string> = { [originalManifestKey(v)]: manifest('up1'), [originalPartKey(v, 'up1', 0)]: 'wrong!' };
		const env = { MEDIA_ORIGINALS: bucket(store) as never };
		assert.equal(await (await serveOriginal(env, v, 'bytes=0-5'))!.text(), 'wrong!');
		// Same size, same video, same isolate: only the upload id is new
		store[originalPartKey(v, 'up2', 0)] = 'right!';
		assert.equal(await (await serveOriginal(env, v, 'bytes=0-5'))!.text(), 'wrong!', 'not finished yet');
		store[originalManifestKey(v)] = manifest('up2');
		assert.equal(await (await serveOriginal(env, v, 'bytes=0-5'))!.text(), 'right!');
	});
	it('gives null (use Bunny) without a manifest or with a gap', async () => {
		const other = '2b3c2a1e-1111-2222-3333-444455556666';
		assert.equal(await serveOriginal({ MEDIA_ORIGINALS: bucket({ [originalPartKey(other, 'up1', 0)]: 'abc' }) as never }, other, null), null);
		const g = '1b3c2a1e-1111-2222-3333-444455556666';
		const gap = { [originalManifestKey(g)]: JSON.stringify({ uploadId: 'up1', size: 12, parts: 1, completedAt: 'x' }), [originalPartKey(g, 'up1', 0)]: 'abcdefgh' };
		assert.equal(await serveOriginal({ MEDIA_ORIGINALS: bucket(gap) as never }, g, null), null);
	});
	it('retries transient R2 10001/10043 errors on manifest, list, and part reads', async () => {
		const v = '4b3c2a1e-1111-2222-3333-444455556666';
		const store: Record<string, string> = {
			[originalManifestKey(v)]: JSON.stringify({ uploadId: 'up1', size: 6, parts: 1, completedAt: 'x' }),
			[originalPartKey(v, 'up1', 0)]: 'hello!',
		};
		const inner = bucket(store);
		const seen: Record<string, number> = {};
		const flaky = {
			async get(key: string, opts?: { range?: { offset: number; length: number } }) {
				seen[key] = (seen[key] ?? 0) + 1;
				if (seen[key] === 1) throw new Error('get: We encountered an internal error. Please try again. (10001)');
				return inner.get(key, opts);
			},
			async list(o: { prefix: string }) {
				seen.list = (seen.list ?? 0) + 1;
				if (seen.list === 1) throw new Error('list: We encountered an internal error. Please try again. (10043)');
				return inner.list(o);
			},
		};
		const res = await serveOriginal({ MEDIA_ORIGINALS: flaky as never }, v, 'bytes=0-5');
		assert.equal(res!.status, 206);
		assert.equal(await res!.text(), 'hello!');
		assert.equal(seen[originalManifestKey(v)], 2);
		assert.equal(seen.list, 2);
		assert.equal(seen[originalPartKey(v, 'up1', 0)], 2);
	});
});

describe('handleSourceRequest error branches', () => {
	const env = {} as never;
	it('returns 503 on transient R2 error and 500 on non-transient error for /original', async () => {
		const req = () => new Request('http://source.internal/original', { headers: { range: 'bytes=0-10', 'x-original-upload': 'up1' } });
		const r503 = await handleSourceRequest(req(), env, VID, {
			serveOriginal: async () => { throw new Error('get: internal error (10001)'); },
		});
		assert.equal(r503.status, 503);
		const r500 = await handleSourceRequest(req(), env, VID, {
			serveOriginal: async () => { throw new Error('bad manifest json'); },
		});
		assert.equal(r500.status, 500);
	});

	it('returns 503 source_unavailable when R2-only /src read fails transiently, else 404 source_missing', async () => {
		const req = () => new Request('http://source.internal/src', { headers: { range: 'bytes=0-10' } });
		const r503 = await handleSourceRequest(req(), env, VID, {
			serveOriginal: async () => { throw new Error('get: internal error (10043)'); },
			sourceCandidates: async () => [],
		});
		assert.equal(r503.status, 503);
		assert.equal(await r503.text(), 'source_unavailable');

		const r404 = await handleSourceRequest(req(), env, VID, {
			serveOriginal: async () => null,
			sourceCandidates: async () => [],
		});
		assert.equal(r404.status, 404);
		assert.equal(await r404.text(), 'source_missing');
	});
});
