// Stand in for the Worker's outbound handlers. The job server, its loopback
// original reader, FFmpeg and FFprobe all run as they do in the container.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import { URL } from 'node:url';

const { Response } = globalThis;

const source = process.env.TEST_SOURCE;
const size = statSync(source).size;
const fetchLoopback = globalThis.fetch;
let uploadedBytes = 0;
let remoteReads = 0;
let localDownloads = 0;
/** Keys the job PUT (media.internal), and the staged files it read (TEST_STAGING: a folder standing in for staging.internal) */
const uploadedKeys = [];
const stagedReads = [];
const masters = {};
/** TEST_WORK: a folder standing in for work.internal, kept from one container to the next; what this one wrote and read of it */
const work = { put: [], got: [] };
/** TEST_OUT: a folder that gets what the job uploads */
const keep = (dir, key, body) => {
	mkdirSync(dirname(join(dir, key)), { recursive: true });
	writeFileSync(join(dir, key), body);
};
/** Multipart uploads (TRANSCODER_MULTIPART_ABOVE): keys completed in parts, parts sent, uploads aborted */
const multipart = { completed: [], parts: 0, aborted: 0, open: new Map() };
let nextUpload = 0;
/** What the job read back of its own output (TEST_OUT, TEST_PREFIX) */
const rendition = { reads: 0 };

globalThis.fetch = async (input, init) => {
	const url = new URL(input);
	switch (url.hostname) {
		case 'source.internal': {
			if (process.env.TEST_MISSING_ORIGINAL === '1') return new Response('source_missing', { status: 404 });
			const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
			assert.ok(range);
			const start = Number(range[1]);
			const end = Math.min(Number(range[2]), size - 1);
			if (url.pathname === '/original') {
				assert.equal(init.headers['x-original-upload'], 'kept-source');
				remoteReads++;
				if (process.env.TEST_UNREADABLE_ORIGINAL === '1' && end > 0) {
					return new Response('original_unavailable', { status: 503 });
				}
			} else {
				assert.equal(url.pathname, '/src');
				if (end !== 0) localDownloads++;
			}
			const stream = createReadStream(source, { start, end, signal: init.signal, highWaterMark: 1024 ** 2 });
			return new Response(Readable.toWeb(stream), {
				status: 206,
				headers: {
					'content-range': `bytes ${start}-${end}/${size}`,
					'x-media-source': 'original',
					'x-original-upload': 'kept-source',
				},
			});
		}
		case 'review.internal':
			keep(process.env.TEST_OUT, decodeURIComponent(url.pathname.slice(1)), Buffer.from(await new Response(init.body).arrayBuffer()));
			return new Response(null, { status: 201 });
		case 'mp4.internal':
		case 'media.internal': {
			if (url.searchParams.has('uploads') || url.searchParams.has('uploadId')) {
				const key = decodeURIComponent(url.pathname.slice(1));
				const id = url.searchParams.get('uploadId');
				if (init.method === 'POST' && url.searchParams.has('uploads')) {
					const uploadId = `u${process.pid}-${++nextUpload}`;
					multipart.open.set(uploadId, { key, parts: new Map() });
					return Response.json({ uploadId });
				}
				const upload = multipart.open.get(id);
				if (init.method === 'DELETE') {
					multipart.open.delete(id);
					multipart.aborted++;
					return new Response(null, { status: 204 });
				}
				assert.ok(upload && upload.key === key, 'a known upload of this key');
				if (init.method === 'PUT') {
					const n = Number(url.searchParams.get('partNumber'));
					const body = Buffer.from(await new Response(init.body).arrayBuffer());
					assert.equal(body.length, Number(init.headers['content-length']));
					if (String(n) === process.env.TEST_MULTIPART_FAIL_PART) return new Response('storage_busy', { status: 503 });
					multipart.parts++;
					upload.parts.set(n, body);
					// Heard by a test that stops the container in the middle of an upload
					if (process.env.TEST_PARTS) process.send({ part: multipart.parts, key });
					return Response.json({ partNumber: n, etag: `e${n}` });
				}
				const { parts, size } = JSON.parse(init.body);
				const joined = Buffer.concat(parts.map((p) => upload.parts.get(p.partNumber)));
				assert.equal(joined.length, size);
				multipart.open.delete(id);
				multipart.completed.push(key);
				uploadedBytes += size;
				uploadedKeys.push(key);
				if (process.env.TEST_OUT) keep(process.env.TEST_OUT, key, joined);
				return Response.json({ size }, { status: 201 });
			}
			assert.equal(init.method, 'PUT');
			const body = await new Response(init.body).arrayBuffer();
			uploadedBytes += body.byteLength;
			const key = decodeURIComponent(url.pathname.slice(1));
			uploadedKeys.push(key);
			// The order, which the times of files written within a few milliseconds don't tell
			if (process.env.TEST_PLACES) process.stderr.write(`uploaded ${key}\n`);
			if (process.env.TEST_OUT) keep(process.env.TEST_OUT, key, Buffer.from(body));
			if (key.endsWith('.m3u8')) masters[key] = Buffer.from(body).toString('utf8');
			return new Response(null, { status: 201 });
		}
		case 'places.internal':
			return process.env.TEST_PLACES ? new Response(process.env.TEST_PLACES) : new Response('missing', { status: 404 });
		case 'rendition.internal': {
			const file = join(process.env.TEST_OUT, process.env.TEST_PREFIX, decodeURIComponent(url.pathname.slice(1)));
			rendition.reads++;
			if (rendition.reads <= Number(process.env.TEST_RENDITION_FAILS || 0)) return new Response('storage_busy', { status: 503 });
			if (!existsSync(file)) return new Response('missing', { status: 404 });
			const bytes = readFileSync(file);
			const range = /^bytes=(\d+)-(\d+)$/.exec(init?.headers?.range ?? '');
			if (!range) return new Response(bytes);
			const end = Math.min(Number(range[2]), bytes.length - 1);
			return new Response(bytes.subarray(Number(range[1]), end + 1), { status: 206, headers: { 'content-range': `bytes ${range[1]}-${end}/${bytes.length}` } });
		}
		case 'staging.internal': {
			const rel = decodeURIComponent(url.pathname.slice(1));
			const file = process.env.TEST_STAGING ? join(process.env.TEST_STAGING, rel) : '';
			stagedReads.push(rel);
			// A staged file the Worker fails to serve (the CPU limit of #2547): 503 every time
			if (rel === process.env.TEST_STAGING_FAIL) return new Response('Worker exceeded CPU time limit.', { status: 503 });
			if (!file || !existsSync(file)) return new Response('missing', { status: 404 });
			return new Response(Readable.toWeb(createReadStream(file)), { headers: { 'content-length': String(statSync(file).size) } });
		}
		case 'work.internal': {
			const name = url.pathname.slice(1);
			assert.match(name, /^[\w.-]+$/);
			if (!process.env.TEST_WORK || process.env.TEST_WORK_FAILS) return new Response('storage', { status: 500 });
			if (init?.method === 'PUT') {
				keep(process.env.TEST_WORK, name, Buffer.from(await new Response(init.body).arrayBuffer()));
				work.put.push(name);
				return new Response(null, { status: 201 });
			}
			const file = join(process.env.TEST_WORK, name);
			if (!existsSync(file)) return new Response('missing', { status: 404 });
			work.got.push(name);
			return new Response(readFileSync(file));
		}
		case 'split.internal': {
			// The job's Durable Object: the test serves the table to every container of the encode
			if (!process.env.TEST_SPLIT) return new Response('no table', { status: 500 });
			const answer = await fetchLoopback(`${process.env.TEST_SPLIT}${url.pathname}`, init);
			if (url.pathname === '/left') process.send({ left: JSON.parse(init.body), work });
			return answer;
		}
		case 'control.internal': {
			const event = JSON.parse(init.body);
			if (process.env.TEST_WORK && event.type === 'progress') process.send({ event });
			if (event.type === 'ready' || event.type === 'failed') {
				process.send({ event, uploadedBytes, remoteReads, localDownloads, uploadedKeys, stagedReads, work, rendition, playlists: masters, multipart: { completed: multipart.completed, parts: multipart.parts, aborted: multipart.aborted, open: multipart.open.size } });
			}
			return new Response(null, { status: 204 });
		}
		default:
			assert.equal(url.hostname, '127.0.0.1');
			return fetchLoopback(input, init);
	}
};
