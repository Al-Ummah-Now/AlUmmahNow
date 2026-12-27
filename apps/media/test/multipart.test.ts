/**
 * Multipart uploads of large rendition files: the container's side (container/multipart.mjs) and the
 * Worker's outbound handler (src/multipart.ts), against a fake R2 that keeps parts like R2 does.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MULTIPART_ABOVE, PART_BYTES, R2_MAX_PARTS, R2_PART_MIN_BYTES, partPlan, putMultipart, RollingUpload, ROLLING_PART_BYTES, usesMultipart } from '../container/multipart.mjs';
import { abortOpenUploads, answerMultipart, completeParts, isMultipartRequest, MAX_PARTS, type MultipartTracker, type OpenUpload } from '../src/multipart';

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** What putMultipart throws once it gives up */
type Failed = Error & { fatal?: boolean; multipart: { state: string; failedPart?: number; partsDone: number; parts: number } };

/** R2 as the binding shows it: uploads with parts, complete joins them in order, abort drops them. */
class FakeR2 {
	uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; state: 'open' | 'complete' | 'aborted' }>();
	objects = new Map<string, { bytes: Uint8Array; uploaded: Date; contentType?: string }>();
	classA = 0;
	failPart: ((n: number, attempt: number) => Error | null) | null = null;
	failComplete: Error | null = null;
	completeLosesAnswer = false;
	attempts = new Map<number, number>();
	next = 0;
	lastType: string | undefined;
	async createMultipartUpload(key: string, o?: { httpMetadata?: { contentType?: string } }) {
		this.classA++;
		const uploadId = `up${++this.next}`;
		this.uploads.set(uploadId, { key, parts: new Map(), state: 'open' });
		this.lastType = o?.httpMetadata?.contentType;
		return this.resumeMultipartUpload(key, uploadId);
	}
	resumeMultipartUpload(key: string, uploadId: string) {
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- the part methods read the fake's state
		const self = this;
		const live = () => {
			const u = self.uploads.get(uploadId);
			if (!u || u.key !== key || u.state !== 'open') throw new Error('completeMultipartUpload: The specified multipart upload does not exist. (10024)');
			return u;
		};
		return {
			key, uploadId,
			async uploadPart(partNumber: number, value: ReadableStream<Uint8Array>) {
				self.classA++;
				const u = live();
				const attempt = (self.attempts.get(partNumber) ?? 0) + 1;
				self.attempts.set(partNumber, attempt);
				const chunks: Uint8Array[] = [];
				for await (const c of value as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
				const bad = self.failPart?.(partNumber, attempt);
				if (bad) throw bad;
				u.parts.set(partNumber, Buffer.concat(chunks));
				return { partNumber, etag: `e${partNumber}-${attempt}` };
			},
			async complete(parts: { partNumber: number; etag: string }[]) {
				self.classA++;
				if (self.failComplete) throw self.failComplete;
				const u = live();
				const sizes = parts.map((p) => u.parts.get(p.partNumber)!.length);
				// R2: every part but the last of one size
				assert.ok(sizes.slice(0, -1).every((n) => n === sizes[0]), 'parts of one size');
				self.objects.set(key, { bytes: Buffer.concat(parts.map((p) => u.parts.get(p.partNumber)!)), uploaded: new Date() });
				u.state = 'complete';
				if (self.completeLosesAnswer) {
					self.completeLosesAnswer = false;
					throw new Error('Network connection lost.');
				}
				return {};
			},
			async abort() {
				const u = self.uploads.get(uploadId);
				if (!u || u.state !== 'open') throw new Error('abortMultipartUpload: The specified multipart upload does not exist. (10024)');
				u.state = 'aborted';
				u.parts.clear();
			},
		};
	}
	async head(key: string) {
		const o = this.objects.get(key);
		return o ? { size: o.bytes.length, uploaded: o.uploaded } : null;
	}
	open() {
		return [...this.uploads.values()].filter((u) => u.state === 'open').length;
	}
}

class Tracker implements MultipartTracker {
	open: OpenUpload[] = [];
	async opened(key: string, uploadId: string) {
		this.open.push({ key, uploadId, at: Date.now() });
	}
	async closed(key: string, uploadId: string) {
		this.open = this.open.filter((u) => !(u.key === key && u.uploadId === uploadId));
	}
}

/** The container's fetch to media.internal, answered by the Worker handler over the fake R2. */
function wire(r2: FakeR2, tracker = new Tracker(), seen: string[] = []) {
	const fetchFn = async (url: string, init: RequestInit & { duplex?: string } = {}) => {
		seen.push(`${init.method} ${new URL(url).search}`);
		const req = new Request(url, init as RequestInit);
		const key = decodeURIComponent(new URL(url).pathname.slice(1));
		return answerMultipart(r2 as never, key, req, tracker);
	};
	return { fetchFn: fetchFn as unknown as typeof fetch, tracker, seen };
}

/** The container's retry, without the waiting (gives up at once on a fatal error, as server.mjs does). */
const retrying = async (_what: string, fn: () => Promise<unknown>, tries = 5) => {
	let last: unknown;
	for (let i = 0; i < tries; i++) {
		try {
			return await fn();
		} catch (error) {
			last = error;
			if ((error as { fatal?: boolean })?.fatal) throw error;
		}
	}
	throw last;
};

function tempFile(size: number) {
	const dir = mkdtempSync(join(tmpdir(), 'multipart-'));
	const file = join(dir, 'stream.mp4');
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 255;
	writeFileSync(file, bytes);
	return { dir, file, bytes };
}

describe('when a file goes in parts, and how many', () => {
	it('uses parts only above 1 GiB, in 512 MiB parts', () => {
		assert.equal(MULTIPART_ABOVE, GiB);
		assert.equal(PART_BYTES, 512 * MiB);
		assert.equal(usesMultipart(GiB), false);
		assert.equal(usesMultipart(GiB + 1), true);
		assert.equal(usesMultipart(10, { above: 5 }), true);
		assert.ok(PART_BYTES >= R2_PART_MIN_BYTES && PART_BYTES <= 5 * GiB);
	});
	it('splits into equal parts but the last, covering every byte once', () => {
		const size = 4.6e9; // a 2-hour 1080p stream.mp4 near its cap
		const { partBytes, parts } = partPlan(size);
		assert.equal(partBytes, 512 * MiB);
		assert.equal(parts.length, 9);
		assert.equal(parts[0]!.start, 0);
		for (let i = 1; i < parts.length; i++) assert.equal(parts[i]!.start, parts[i - 1]!.end + 1);
		assert.equal(parts.at(-1)!.end, size - 1);
		assert.ok(parts.slice(0, -1).every((p) => p.end - p.start + 1 === partBytes));
	});
	it('grows the part only past 10,000 parts, and refuses past R2\'s object limit', () => {
		const huge = 6 * 1024 * GiB;
		const { partBytes, parts } = partPlan(huge - 6 * GiB, { partBytes: 5 * MiB });
		assert.ok(parts.length <= R2_MAX_PARTS);
		assert.equal(partBytes % MiB, 0);
		assert.throws(() => partPlan(60 * 1024 * GiB), /object limit/);
		assert.throws(() => partPlan(0), /bad size/);
	});
});

describe('putMultipart (container) through the Worker handler', () => {
	it('uploads every part, completes, and stores the file byte for byte', async () => {
		const { dir, file, bytes } = tempFile(23 * 1024 + 5);
		try {
			const r2 = new FakeR2();
			const { fetchFn, tracker, seen } = wire(r2);
			const states: string[] = [];
			const n = await putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying, onState: (s: { state: string }) => states.push(s.state) });
			assert.equal(n, bytes.length);
			assert.deepEqual(Buffer.compare(Buffer.from(r2.objects.get('pub/v1/r1/1080p/stream.mp4')!.bytes), Buffer.from(bytes)), 0);
			// create + 5 parts + complete: seven Class A operations
			assert.equal(r2.classA, 7);
			assert.equal(seen.filter((x) => x.startsWith('PUT')).length, 5);
			assert.equal(tracker.open.length, 0, 'closed once complete');
			assert.deepEqual([states[0], states.at(-2), states.at(-1)], ['creating', 'completing', 'complete']);
			assert.equal(r2.lastType, 'video/mp4');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('sends a part that failed again alone, never the whole file', async () => {
		const { dir, file, bytes } = tempFile(20 * 1024);
		try {
			const r2 = new FakeR2();
			r2.failPart = (n, attempt) => (n === 3 && attempt < 3 ? new Error('We encountered an internal error. Please try again. (10001)') : null);
			const { fetchFn } = wire(r2);
			await putMultipart({ host: 'media.internal', key: 'pub/v1/r1/720p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying });
			assert.deepEqual([...r2.attempts.entries()].sort(), [[1, 1], [2, 1], [3, 3], [4, 1]]);
			assert.equal(Buffer.compare(Buffer.from(r2.objects.get('pub/v1/r1/720p/stream.mp4')!.bytes), Buffer.from(bytes)), 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('aborts the upload when a part keeps failing: no parts left, the state says where it stopped', async () => {
		const { dir, file, bytes } = tempFile(20 * 1024);
		try {
			const r2 = new FakeR2();
			r2.failPart = (n) => (n === 2 ? new Error('We encountered an internal error. Please try again. (10001)') : null);
			const { fetchFn, tracker } = wire(r2);
			let last: { state?: string } = {};
			await assert.rejects(
				putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying, onState: (s: { state: string }) => (last = s) }),
				(e: Failed) => e.fatal === false && e.multipart.state === 'aborted' && e.multipart.failedPart === 2 && e.multipart.partsDone === 1 && e.multipart.parts === 4,
			);
			assert.equal(last.state, 'aborted');
			assert.equal(r2.open(), 0, 'nothing left open in R2');
			assert.equal(r2.objects.size, 0);
			assert.equal(tracker.open.length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('keeps abort_failed when the abort cannot reach the Worker (the job\'s end aborts it)', async () => {
		const { dir, file, bytes } = tempFile(12 * 1024);
		try {
			const r2 = new FakeR2();
			const inner = wire(r2);
			const fetchFn = (async (url: string, init: RequestInit = {}) => {
				if (init.method === 'DELETE') throw new Error('connection refused');
				if (init.method === 'PUT') return new Response('storage_busy', { status: 503 });
				return inner.fetchFn(url, init);
			}) as unknown as typeof fetch;
			await assert.rejects(
				putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying }),
				(e: Failed) => e.multipart.state === 'abort_failed' && e.multipart.failedPart === 1,
			);
			// The Worker recorded it: the attempt's end aborts it
			assert.equal(inner.tracker.open.length, 1);
			assert.equal(await abortOpenUploads(() => r2 as never, inner.tracker.open), 1);
			assert.equal(r2.open(), 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('stops retrying a step the Worker refuses for good (4xx), and the job is still retried', async () => {
		const { dir, file, bytes } = tempFile(12 * 1024);
		try {
			let creates = 0;
			const fetchFn = (async () => {
				creates++;
				return new Response('key outside the job', { status: 403 });
			}) as unknown as typeof fetch;
			await assert.rejects(
				putMultipart({ host: 'media.internal', key: 'x/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying }),
				(e: Failed) => /HTTP 403/.test(e.message) && e.fatal === false && e.multipart.state === 'create_failed',
			);
			assert.equal(creates, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('a complete whose answer was lost and is sent again succeeds (idempotent)', async () => {
		const { dir, file, bytes } = tempFile(11 * 1024);
		try {
			const r2 = new FakeR2();
			r2.completeLosesAnswer = true;
			const { fetchFn, tracker } = wire(r2);
			await putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn, retrying });
			assert.equal(r2.objects.get('pub/v1/r1/1080p/stream.mp4')!.bytes.length, bytes.length);
			assert.equal(tracker.open.length, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('a job retry starts a new upload; the earlier attempt\'s open one is aborted, and the object is whole', async () => {
		const { dir, file, bytes } = tempFile(15 * 1024);
		try {
			const r2 = new FakeR2();
			const tracker = new Tracker();
			// Attempt 1: the container dies after part 1 (no abort, no complete)
			const first = wire(r2, tracker);
			let parts = 0;
			const dying = (async (url: string, init: RequestInit = {}) => {
				if (init.method === 'PUT' && ++parts > 1) throw Object.assign(new Error('container stopped'), { fatal: true });
				if (init.method === 'DELETE') throw new Error('container stopped');
				return first.fetchFn(url, init);
			}) as unknown as typeof fetch;
			await assert.rejects(putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn: dying, retrying }));
			assert.equal(r2.open(), 1);
			// The attempt ends (finishFailed): the Durable Object aborts what it recorded
			await abortOpenUploads(() => r2 as never, tracker.open);
			tracker.open = [];
			assert.equal(r2.open(), 0);
			// Attempt 2 uploads again from the start
			await putMultipart({ host: 'media.internal', key: 'pub/v1/r1/1080p/stream.mp4', file, size: bytes.length, partBytes: 5 * 1024, fetchFn: wire(r2, tracker).fetchFn, retrying });
			assert.equal(Buffer.compare(Buffer.from(r2.objects.get('pub/v1/r1/1080p/stream.mp4')!.bytes), Buffer.from(bytes)), 0);
			assert.equal(r2.uploads.size, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('answerMultipart (Worker): what it refuses', () => {
	const req = (q: string, init: RequestInit & { duplex?: string } = {}) => new Request(`http://media.internal/pub/v1/r1/1080p/stream.mp4${q}`, init as RequestInit);
	const KEY = 'pub/v1/r1/1080p/stream.mp4';
	it('tells multipart steps from plain PUTs', () => {
		assert.equal(isMultipartRequest(new URL('http://m/k?uploads')), true);
		assert.equal(isMultipartRequest(new URL('http://m/k?uploadId=a&partNumber=1')), true);
		assert.equal(isMultipartRequest(new URL('http://m/k')), false);
	});
	it('records an upload before it answers, so a lost answer still gets aborted', async () => {
		const r2 = new FakeR2();
		const t = new Tracker();
		const res = await answerMultipart(r2 as never, KEY, req('?uploads', { method: 'POST' }), t);
		const { uploadId } = (await res.json()) as { uploadId: string };
		assert.deepEqual(t.open.map((u) => [u.key, u.uploadId]), [[KEY, uploadId]]);
	});
	it('refuses a part with no length, a bad part number, or above 5 GiB; a missing uploadId', async () => {
		const r2 = new FakeR2();
		const body = new Uint8Array(4);
		assert.equal((await answerMultipart(r2 as never, KEY, req('?uploadId=u&partNumber=0', { method: 'PUT', body, headers: { 'content-length': '4' } }))).status, 400);
		assert.equal((await answerMultipart(r2 as never, KEY, req(`?uploadId=u&partNumber=${MAX_PARTS + 1}`, { method: 'PUT', body, headers: { 'content-length': '4' } }))).status, 400);
		assert.equal((await answerMultipart(r2 as never, KEY, req('?uploadId=u&partNumber=1', { method: 'PUT', body: new ReadableStream(), duplex: 'half' }))).status, 411);
		assert.equal((await answerMultipart(r2 as never, KEY, req('?uploadId=u&partNumber=1', { method: 'PUT', body, headers: { 'content-length': String(5 * GiB + 1) } }))).status, 413);
		assert.equal((await answerMultipart(r2 as never, KEY, req('?uploadId=&partNumber=1', { method: 'PUT', body }))).status, 400);
	});
	it('answers 503 for a transient R2 failure (the container retries that step) and throws anything else', async () => {
		const r2 = new FakeR2();
		const t = new Tracker();
		const { uploadId } = (await (await answerMultipart(r2 as never, KEY, req('?uploads', { method: 'POST' }), t)).json()) as { uploadId: string };
		r2.failPart = () => new Error('uploadPart: We encountered an internal error. Please try again. (10001)');
		const busy = await answerMultipart(r2 as never, KEY, req(`?uploadId=${uploadId}&partNumber=1`, { method: 'PUT', body: new Uint8Array(4), headers: { 'content-length': '4' } }), t);
		assert.equal(busy.status, 503);
		assert.equal(busy.headers.get('retry-after'), '1');
		r2.failPart = () => new TypeError('bad');
		await assert.rejects(answerMultipart(r2 as never, KEY, req(`?uploadId=${uploadId}&partNumber=1`, { method: 'PUT', body: new Uint8Array(4), headers: { 'content-length': '4' } }), t));
	});
	it('a complete of an upload that is gone and left no object is not taken as done', async () => {
		const r2 = new FakeR2();
		r2.failComplete = new Error('completeMultipartUpload: We encountered an internal error. Please try again. (10001)');
		const res = await answerMultipart(r2 as never, KEY, req('?uploadId=nope', { method: 'POST', body: JSON.stringify({ parts: [{ partNumber: 1, etag: 'e' }], size: 4 }) }));
		assert.equal(res.status, 503);
	});
	it('takes only parts 1…n with etags and a size', () => {
		assert.deepEqual(completeParts({ parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 2, etag: 'b' }], size: 9 }), { parts: [{ partNumber: 1, etag: 'a' }, { partNumber: 2, etag: 'b' }], size: 9 });
		assert.equal(completeParts({ parts: [{ partNumber: 2, etag: 'b' }], size: 9 }), null);
		assert.equal(completeParts({ parts: [{ partNumber: 1, etag: '' }], size: 9 }), null);
		assert.equal(completeParts({ parts: [{ partNumber: 1, etag: 'a' }] }), null);
		assert.equal(completeParts({ parts: [], size: 9 }), null);
	});
	it('an abort of an upload already gone is fine (204) and forgets it', async () => {
		const r2 = new FakeR2();
		const t = new Tracker();
		t.open.push({ key: KEY, uploadId: 'gone', at: 0 });
		const res = await answerMultipart(r2 as never, KEY, req('?uploadId=gone', { method: 'DELETE' }), t);
		assert.equal(res.status, 204);
		assert.equal(t.open.length, 0);
	});
});

describe('RollingUpload: a file sent while it is written', () => {
	const KEY = 'pub/v1/r1/1080p/stream.mp4';
	const start = (r2: FakeR2, tracker = new Tracker(), seen: string[] = []) => new RollingUpload({ host: 'media.internal', key: KEY, partBytes: 1000, fetchFn: wire(r2, tracker, seen).fetchFn, retrying });
	const bytes = Buffer.from(Array.from({ length: 5500 }, (_, i) => (i * 7) % 251));

	it('24 hours of 1080p at the bitrate cap are far below R2\'s 10,000 parts', () => {
		assert.ok(ROLLING_PART_BYTES >= R2_PART_MIN_BYTES);
		assert.ok((5_000_000 / 8) * 86_400 * 1.02 / ROLLING_PART_BYTES < 900);
	});

	it('any sizes written come out as one file, in equal parts, with at most two parts in memory', async () => {
		for (const size of [1, 333, 1000, 2700]) {
			const r2 = new FakeR2();
			const upload = start(r2);
			for (let at = 0; at < bytes.length; at += size) {
				await upload.write(bytes.subarray(at, at + size));
				assert.ok(upload.filled <= 1000);
			}
			assert.equal(r2.objects.size, 0, 'nothing is readable before the end');
			assert.equal(await upload.finish(), bytes.length);
			assert.ok(Buffer.from(r2.objects.get(KEY)!.bytes).equals(bytes));
			assert.equal(r2.uploads.get('up1')!.parts.size, 6);
			assert.equal(r2.open(), 0);
			await upload.abort();
			assert.equal(r2.objects.size, 1, 'an abort after the end changes nothing');
		}
	});

	it('a file of whole parts has no empty last one, and one that fits a part is a plain PUT', async () => {
		const r2 = new FakeR2();
		const whole = start(r2);
		await whole.write(bytes.subarray(0, 2000));
		await whole.finish();
		assert.equal(r2.uploads.get('up1')!.parts.size, 2);
		const puts: string[] = [];
		const small = new RollingUpload({ host: 'media.internal', key: KEY, partBytes: 1000, retrying, fetchFn: (async (url: string, init: RequestInit) => {
			puts.push(`${init.method} ${url} ${(await new Response(init.body).arrayBuffer()).byteLength}`);
			return new Response(null, { status: 201 });
		}) as unknown as typeof fetch });
		await small.write(bytes.subarray(0, 1000));
		assert.equal(await small.finish(), 1000);
		assert.deepEqual(puts, [`PUT http://media.internal/${KEY} 1000`]);
	});

	it('sends a part that failed again; when it keeps failing the error is the storage\'s and nothing stays open', async () => {
		const once = new FakeR2();
		once.failPart = (n, attempt) => (n === 2 && attempt < 3 ? new Error('Network connection lost.') : null);
		const upload = start(once);
		await upload.write(bytes);
		await upload.finish();
		assert.ok(Buffer.from(once.objects.get(KEY)!.bytes).equals(bytes));

		const r2 = new FakeR2();
		const tracker = new Tracker();
		r2.failPart = (n) => (n === 2 ? new Error('Network connection lost.') : null);
		const failing = start(r2, tracker);
		await assert.rejects((async () => {
			await failing.write(bytes);
			await failing.finish();
		})(), (e: Failed & { storage?: boolean }) => e.storage === true && e.fatal === false && e.multipart.failedPart === 2);
		await failing.abort();
		assert.equal(r2.open(), 0);
		assert.deepEqual(tracker.open, []);
		assert.equal(r2.objects.size, 0);
		await assert.rejects(failing.write(bytes), /after its end/);
	});

	it('an abort stops the part that is being sent', async () => {
		const r2 = new FakeR2();
		const { fetchFn } = wire(r2);
		let hung = 0;
		const upload = new RollingUpload({ host: 'media.internal', key: KEY, partBytes: 1000, retrying, fetchFn: ((url: string, init: RequestInit) => {
			if (init.method !== 'PUT') return fetchFn(url, init);
			hung++;
			return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
		}) as unknown as typeof fetch });
		await upload.write(bytes.subarray(0, 1500));
		await upload.abort();
		assert.equal(hung, 1);
		assert.equal(r2.open(), 0);
	});
});
