import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { openOriginalInput, originalBytes } from '../container/original-input.mjs';
import { download, largeOriginal } from '../container/server.mjs';

const run = promisify(execFile);
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

it('retries from the first unconsumed byte of a broken source range', async () => {
	const size = 4;
	const ranges: (string | undefined)[] = [];
	const fetchRange: typeof fetch = async (_url, init) => {
		const headers = new Headers(init?.headers);
		assert.equal(headers.get('x-original-upload'), 'the-upload');
		const range = headers.get('range') ?? undefined;
		ranges.push(range);
		const start = ranges.length === 1 ? 0 : 2;
		return new Response(Uint8Array.of(start, start + 1), {
			status: 206, headers: { 'content-range': `bytes ${start}-3/4` },
		});
	};
	const bytes: number[] = [];
	for await (const part of originalBytes({ size, uploadId: 'the-upload' }, undefined, undefined, { fetchRange })) bytes.push(...part);
	assert.deepEqual(bytes, [0, 1, 2, 3]);
	assert.deepEqual(ranges, ['bytes=0-3', 'bytes=2-3']);
});

it('FFmpeg decodes an MP4 with its index beyond 16 GiB over bounded ranges', { skip: !hasFfmpeg }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'original-input-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const video = join(dir, 'original.mp4');
	await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=32x32:rate=24', '-t', '1', '-c:v', 'mpeg4', video]);
	const mp4 = await readFile(video);
	let moov = 0;
	while (moov + 8 <= mp4.length && mp4.toString('ascii', moov + 4, moov + 8) !== 'moov') moov += mp4.readUInt32BE(moov);
	assert.ok(moov < mp4.length);
	const padding = 16 * 1024 ** 3;
	const free = Buffer.alloc(16);
	free.writeUInt32BE(1); // extended atom length
	free.write('free', 4);
	free.writeBigUInt64BE(BigInt(padding), 8);
	const file = await open(video, 'r+');
	try {
		await file.write(free, 0, free.length, moov);
		await file.truncate(moov + padding);
		await file.write(mp4.subarray(moov), 0, mp4.length - moov, moov + padding);
	} finally {
		await file.close();
	}

	const size = mp4.length + padding;
	let sought = false;
	const fetchRange: typeof fetch = async (url, init) => {
		assert.equal(url, 'http://source.internal/original');
		const headers = new Headers(init?.headers);
		assert.equal(headers.get('x-original-upload'), 'fixture');
		const m = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '')!;
		const [start, end] = [Number(m[1]), Number(m[2])];
		assert.ok(end - start < 64 * 1024 ** 2);
		sought ||= start >= padding;
		return new Response(Readable.toWeb(createReadStream(video, { start, end, signal: init?.signal ?? undefined })) as ReadableStream, {
			status: 206, headers: { 'content-range': `bytes ${start}-${end}/${size}` },
		});
	};
	const input = await openOriginalInput({ size, uploadId: 'fixture' }, { fetchRange });
	t.after(() => input.close());
	const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input.url]);
	assert.equal(Number(stdout), 1);
	await run('ffmpeg', ['-v', 'error', '-xerror', '-i', input.url, '-f', 'null', '-']);
	assert.equal(sought, true);
});

it('records remote read failures on openOriginalInput so probe retries instead of failing fatally', async (t) => {
	const fetchRange: typeof fetch = async () => new Response('transient', { status: 503 });
	const input = await openOriginalInput({ size: 1024, uploadId: 'u-err' }, { fetchRange, backoffMs: 1 });
	t.after(() => input.close());
	assert.equal(input.hadReadError(), null);
	await assert.rejects(fetch(input.url, { headers: { range: 'bytes=0-15' } }).then((res) => res.arrayBuffer()));
	assert.ok(input.hadReadError() instanceof Error, 'expected readError to be recorded');
});

it('download validates whole HTTP 200 content-length only when content-encoding is absent', async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'server-download-'));
	t.after(() => rm(dir, { recursive: true, force: true }));

	let truncatedAttempts = 0;
	await assert.rejects(download(join(dir, 'truncated'), 'http://source.internal/src', null, {
		backoffMs: 1,
		fetchFn: async () => {
			truncatedAttempts++;
			return new Response(Uint8Array.of(1, 2, 3), { status: 200, headers: { 'content-length': '10' } });
		},
	}), /source HTTP 200|source stream ended early/);
	assert.equal(truncatedAttempts, 5);

	const bytes = await download(join(dir, 'compressed'), 'http://source.internal/src', null, {
		backoffMs: 1,
		fetchFn: async () => new Response(Uint8Array.of(1, 2, 3, 4, 5), {
			status: 200,
			headers: { 'content-length': '2', 'content-encoding': 'gzip' },
		}),
	});
	assert.equal(bytes, 5);
});

it('largeOriginal retries 5xx responses and returns large original metadata once 206 arrives', async () => {
	let calls = 0;
	const size = 5 * 1024 ** 3 + 123;
	const out = await largeOriginal({
		backoffMs: 1,
		fetchFn: async () => {
			calls++;
			if (calls < 3) return new Response('busy', { status: 503 });
			return new Response(null, {
				status: 206,
				headers: {
					'content-range': `bytes 0-0/${size}`,
					'x-media-source': 'original',
					'x-original-upload': 'up-5g',
				},
			});
		},
	});
	assert.equal(calls, 3);
	assert.deepEqual(out, { size, uploadId: 'up-5g' });
});

it('a large Studio export is read in place too, by its own route and without an upload id; Bunny\'s files are not', async () => {
	const size = 5 * 1024 ** 3;
	const from = (file: string, bytes: number) => largeOriginal({ fetchFn: async () => new Response(null, { status: 206, headers: { 'content-range': `bytes 0-0/${bytes}`, 'x-media-source': file } }) });
	assert.deepEqual(await from('studio', size), { size, file: 'studio' });
	assert.equal(await from('studio', size - 1), null);
	assert.equal(await from('play_1080p.mp4', size), null);
	assert.equal(await from('original', size), null, 'an original without its upload id is not pinned');

	const asked: [string, HeadersInit | undefined][] = [];
	const bytes: number[] = [];
	const fetchRange = (async (url: string, init: RequestInit) => {
		asked.push([url, init.headers]);
		return new Response(Uint8Array.of(1, 2, 3), { status: 206, headers: { 'content-range': 'bytes 0-2/3' } });
	}) as unknown as typeof fetch;
	for await (const part of originalBytes({ size: 3, file: 'studio' }, undefined, undefined, { fetchRange })) bytes.push(...part);
	assert.deepEqual(bytes, [1, 2, 3]);
	assert.deepEqual(asked, [['http://source.internal/src', { range: 'bytes=0-2' }]]);
});
