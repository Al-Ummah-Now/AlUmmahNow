/** Remux-only jobs: the public MP4 backfill (#1182) and the streamed container uploads. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isMp4JobMessage, sanitizeMp4 } from '@al-ummah/shared-types';
import { playlistFiles } from '../container/ladder.mjs';
import { MP4_MAX_ATTEMPTS, mp4QueueAction, renditionObject } from '../src/jobs';
import { answerUpload, storeUpload, UPLOAD_RETRY_AFTER_SECONDS } from '../src/uploads';

const job = (over: Record<string, unknown> = {}) => ({
	kind: 'mp4',
	videoId: '37bcecd3-2449-4c8d-b4f8-f7af7367d95c',
	jobId: 'job-1',
	rev: 'e29db4ad6918a943',
	access: 'pub',
	rungs: [{ name: '360p', width: 640, height: 360 }, { name: '480p', width: 854, height: 480 }],
	queuedAt: '2026-11-13T00:00:00.000Z',
	...over,
});

describe('isMp4JobMessage', () => {
	it('takes a remux-only job of a ready rendition', () => {
		assert.equal(isMp4JobMessage(job()), true);
	});
	it('refuses transcode jobs, bad ids, bad revs and odd rung names', () => {
		assert.equal(isMp4JobMessage(job({ kind: 'transcode' })), false);
		assert.equal(isMp4JobMessage(job({ videoId: '../x' })), false);
		assert.equal(isMp4JobMessage(job({ rev: 'NOT A REV' })), false);
		assert.equal(isMp4JobMessage(job({ access: 'public' })), false);
		assert.equal(isMp4JobMessage(job({ rungs: [] })), false);
		assert.equal(isMp4JobMessage(job({ rungs: [{ name: '../480p', width: 1, height: 1 }] })), false);
		assert.equal(isMp4JobMessage(null), false);
	});
});

describe('sanitizeMp4', () => {
	it('keeps a well-formed MP4 result', () => {
		assert.deepEqual(sanitizeMp4({ file: 'video.mp4', rung: '480p', width: 854, height: 480, bytes: 1234 }), { file: 'video.mp4', rung: '480p', width: 854, height: 480, bytes: 1234 });
	});
	it('drops paths, other files, empty files and missing numbers', () => {
		assert.equal(sanitizeMp4({ file: '../video.mp4', rung: '480p', width: 1, height: 1, bytes: 1 }), undefined);
		assert.equal(sanitizeMp4({ file: 'video.webm', rung: '480p', width: 1, height: 1, bytes: 1 }), undefined);
		assert.equal(sanitizeMp4({ file: 'video.mp4', rung: '480p', width: 1, height: 1, bytes: 0 }), undefined);
		assert.equal(sanitizeMp4({ file: 'video.mp4', rung: '480p', width: 'x', height: 1, bytes: 1 }), undefined);
		assert.equal(sanitizeMp4(null), undefined);
	});
});

describe('playlistFiles', () => {
	const playlist = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:6', '#EXT-X-MAP:URI="init.mp4"', '#EXTINF:6.0,', 'seg_00001.m4s', '#EXTINF:4.2,', 'seg_00002.m4s', '#EXT-X-ENDLIST', ''].join('\n');
	it('lists the init segment then every media segment', () => {
		assert.deepEqual(playlistFiles(playlist), ['init.mp4', 'seg_00001.m4s', 'seg_00002.m4s']);
	});
	it('refuses a playlist that points outside the rung', () => {
		assert.equal(playlistFiles(playlist.replace('seg_00002.m4s', '../priv/x.m4s')), null);
		assert.equal(playlistFiles(playlist.replace('seg_00002.m4s', 'https://evil.example/x.m4s')), null);
	});
	it('refuses a playlist with no segments', () => {
		assert.equal(playlistFiles('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n'), null);
	});
});

describe('mp4QueueAction', () => {
	it('acks a ready job', () => {
		assert.deepEqual(mp4QueueAction({ outcome: 'ready' }, 1), { ack: true, giveUp: false });
	});
	it('waits while a transcode of the video runs, without using up attempts', () => {
		assert.deepEqual(mp4QueueAction({ outcome: 'busy' }, 7), { ack: false, delaySeconds: 600 });
	});
	it('retries a transient failure with backoff, then gives up', () => {
		assert.deepEqual(mp4QueueAction({ outcome: 'failed' }, 1), { ack: false, delaySeconds: 120 });
		assert.deepEqual(mp4QueueAction({ outcome: 'failed' }, 2), { ack: false, delaySeconds: 240 });
		assert.deepEqual(mp4QueueAction({ outcome: 'failed' }, MP4_MAX_ATTEMPTS), { ack: true, giveUp: true });
	});
	it('gives up at once on a fatal failure (no rung, bad playlist, missing segment)', () => {
		assert.deepEqual(mp4QueueAction({ outcome: 'failed', fatal: true }, 1), { ack: true, giveUp: true });
	});
});

describe('storeUpload', () => {
	// Node has no FixedLengthStream (a Workers global): a pass-through stands in for it
	(globalThis as Record<string, unknown>).FixedLengthStream ??= class extends TransformStream {
		constructor() {
			super();
		}
	};

	function bucket() {
		const puts: { key: string; body: unknown; options: { httpMetadata: { contentType: string; cacheControl: string } } }[] = [];
		return {
			puts,
			async put(key: string, body: unknown, options: (typeof puts)[number]['options']) {
				const value = body instanceof ReadableStream ? new Uint8Array(await new Response(body).arrayBuffer()) : new Uint8Array(body as ArrayBuffer);
				puts.push({ key, body: value, options });
				return { key };
			},
		};
	}

	it('streams a body with a Content-Length into R2 with the MP4 type and cache', async () => {
		const b = bucket();
		const data = new Uint8Array([1, 2, 3, 4, 5]);
		const req = new Request('http://mp4.internal/pub/v/r/video.mp4', { method: 'PUT', body: data, headers: { 'content-length': '5' } });
		await storeUpload(b as never, 'pub/v/r/video.mp4', req);
		assert.equal(b.puts.length, 1);
		assert.deepEqual(b.puts[0].body, data);
		assert.equal(b.puts[0].options.httpMetadata.contentType, 'video/mp4');
		assert.match(b.puts[0].options.httpMetadata.cacheControl, /public/);
	});
	it('reads a body without a Content-Length whole', async () => {
		const b = bucket();
		const req = new Request('http://media.internal/pub/v/r/thumb.jpg', { method: 'PUT', body: new Uint8Array([9]) });
		req.headers.delete('content-length');
		await storeUpload(b as never, 'pub/v/r/thumb.jpg', req);
		assert.deepEqual(b.puts[0].body, new Uint8Array([9]));
	});

	// #2204: a transient R2 failure the container retries is a warning and a 503, not an error 500
	const captureLogs = () => {
		const lines = { warn: [] as string[], error: [] as string[] };
		const warn = console.warn;
		const error = console.error;
		console.warn = (line: string) => void lines.warn.push(line);
		console.error = (line: string) => void lines.error.push(line);
		return { lines, restore: () => ((console.warn = warn), (console.error = error)) };
	};
	const put = (key: string, bytes = 3) => new Request(`http://media.internal/${key}`, { method: 'PUT', body: new Uint8Array(bytes), headers: { 'content-length': String(bytes) } });

	for (const message of [
		'put: We encountered an internal error. Please try again. (10001)',
		'put: Reduce your concurrent request rate for the same object. (10058)',
		'put: Please look at cloudflarestatus.com (10043)',
		'Network connection lost.',
	]) {
		it(`answers 503 + Retry-After and logs a warning for "${message}"`, async () => {
			const failing = { async put(_k: string, body: ReadableStream) { await new Response(body).arrayBuffer(); throw new Error(message); } };
			const logs = captureLogs();
			try {
				const res = await answerUpload(failing as never, 'pub/v/r/720p/seg_1.m4s', put('pub/v/r/720p/seg_1.m4s'));
				assert.equal(res.status, 503);
				assert.equal(res.headers.get('Retry-After'), String(UPLOAD_RETRY_AFTER_SECONDS));
			} finally {
				logs.restore();
			}
			assert.equal(logs.lines.error.length, 0);
			assert.equal(logs.lines.warn.length, 1);
			assert.match(logs.lines.warn[0], /R2 write failed; the container retries/);
		});
	}

	it('a real fault is still thrown (an error), and a stored PUT answers 201', async () => {
		const broken = { async put() { throw new TypeError('bucket.put is not a function'); } };
		await assert.rejects(answerUpload(broken as never, 'pub/v/r/a.m4s', put('pub/v/r/a.m4s')), TypeError);
		assert.equal((await answerUpload(bucket() as never, 'pub/v/r/a.m4s', put('pub/v/r/a.m4s'))).status, 201);
	});

	it('a retried PUT of the same key waits until the first write has settled (no 10058 overlap)', async () => {
		let active = 0;
		let overlapped = false;
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		let calls = 0;
		const slow = {
			async put(_k: string, body: ReadableStream) {
				active++;
				if (active > 1) overlapped = true;
				calls++;
				await new Response(body).arrayBuffer();
				if (calls === 1) await held;
				active--;
				return { key: _k };
			},
		};
		const key = 'pub/v/r/720p/seg_2.m4s';
		const first = answerUpload(slow as never, key, put(key));
		await new Promise((r) => setTimeout(r, 10));
		const retry = answerUpload(slow as never, key, put(key));
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(calls, 1, 'the retry has not started while the first write runs');
		release();
		assert.equal((await first).status, 201);
		assert.equal((await retry).status, 201);
		assert.equal(calls, 2);
		assert.equal(overlapped, false);
		// Another key is not held up by it
	});

	it('a body that fails mid-stream answers only after the R2 write has settled', async () => {
		let putSettled = false;
		const b = {
			async put(_k: string, body: ReadableStream) {
				try {
					await new Response(body).arrayBuffer();
				} catch {
					/* the body broke */
				}
				await new Promise((r) => setTimeout(r, 20));
				putSettled = true;
				throw new Error('put: We encountered an internal error. Please try again. (10001)');
			},
		};
		const broken = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)); c.error(new Error('Network connection lost.')); } });
		const req = new Request('http://media.internal/pub/v/r/b.m4s', { method: 'PUT', body: broken, headers: { 'content-length': '3' }, duplex: 'half' } as RequestInit);
		const logs = captureLogs();
		try {
			assert.equal((await answerUpload(b as never, 'pub/v/r/b.m4s', req)).status, 503);
		} finally {
			logs.restore();
		}
		assert.equal(putSettled, true);
	});
});

describe('renditionObject (rendition.internal)', () => {
	const data = new TextEncoder().encode('0123456789');
	/** Just what renditionObject uses of an R2 bucket */
	const bucket = {
		async head(key: string) {
			return key === 'k' ? { size: data.length } : null;
		},
		async get(key: string, opts?: { range?: { offset: number; length: number } }) {
			if (key !== 'k') return null;
			const r = opts?.range;
			const part = r ? data.slice(r.offset, r.offset + r.length) : data;
			return { size: data.length, body: new Blob([part]).stream() };
		},
	} as unknown as R2Bucket;
	it('answers the whole object without a Range', async () => {
		const res = await renditionObject(bucket, 'k', null);
		assert.equal(res.status, 200);
		assert.equal(await res.text(), '0123456789');
	});
	it('answers 206 with only the asked bytes (a segment of a single-file rendition)', async () => {
		const res = await renditionObject(bucket, 'k', 'bytes=2-5');
		assert.equal(res.status, 206);
		assert.equal(res.headers.get('content-range'), 'bytes 2-5/10');
		assert.equal(res.headers.get('content-length'), '4');
		assert.equal(await res.text(), '2345');
		assert.equal(await (await renditionObject(bucket, 'k', 'bytes=8-99')).text(), '89', 'an end past the object is cut to it');
	});
	it('refuses ranges it cannot read, and a missing object is 404', async () => {
		assert.equal((await renditionObject(bucket, 'k', 'bytes=10-12')).status, 416);
		assert.equal((await renditionObject(bucket, 'k', 'bytes=5-2')).status, 416);
		assert.equal((await renditionObject(bucket, 'k', 'bytes=-3')).status, 416);
		assert.equal((await renditionObject(bucket, 'missing', 'bytes=0-1')).status, 404);
		assert.equal((await renditionObject(bucket, 'missing', null)).status, 404);
	});
});

