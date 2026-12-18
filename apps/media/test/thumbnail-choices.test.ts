import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { writeThumbnailChoices } from '../container/thumbnail-choices.mjs';

const exec = promisify(execFile);

async function run(command: string, args: string[], _onLine: unknown, timeout: number) {
	try {
		await exec(command, args, { timeout });
	} catch (error) {
		const failure = error as { code?: number; stderr?: string };
		throw Object.assign(error as Error, { exitCode: failure.code, stderrTail: failure.stderr?.split('\n') });
	}
}

test('samples five portrait JPEG choices across a clip and skips the opening black frames', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'thumbnail-choices-'));
	try {
		const playlist = join(dir, 'index.m3u8');
		await exec('ffmpeg', [
			'-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=198x352:r=10:d=2',
			'-vf', "drawbox=color=black:t=fill:enable='lt(t,0.15)'",
			'-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5', '-sc_threshold', '0', '-threads', '1',
			'-hls_segment_type', 'fmp4', '-hls_time', '0.5', '-hls_playlist_type', 'vod',
			'-hls_segment_filename', join(dir, 'seg_%05d.m4s'), '-f', 'hls', playlist,
		]);
		const files = await writeThumbnailChoices({ input: playlist, out: dir, durationSeconds: 2, run });
		assert.deepEqual(files, [1, 2, 3, 4, 5].map((n) => `choice_${n}.jpg`));
		const bytes = await Promise.all(files.map((file) => readFile(join(dir, file))));
		assert.equal(new Set(bytes.map((image) => image.toString('base64'))).size, 5, 'the choices span the clip');
		assert.ok(bytes.every((image) => image.length < 100_000), 'each image is small');
		const dimensions = await exec('ffprobe', [
			'-v', 'error', '-f', 'image2', '-i', join(dir, 'choice_%d.jpg'),
			'-show_entries', 'frame=width,height', '-of', 'csv=p=0',
		]);
		assert.deepEqual(dimensions.stdout.trim().split('\n'), files.map(() => '180,320'));
		const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', join(dir, files[0]!), '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
		assert.ok(stdout[0]! > 30, 'the first choice should skip the black lead-in');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

/** A single-file (byte-range) rendition of a 2 s clip, as the transcoder writes each rung now. */
async function singleFile(dir: string) {
	const playlist = join(dir, 'index.m3u8');
	await exec('ffmpeg', [
		'-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=198x352:r=10:d=2',
		'-c:v', 'libx264', '-preset', 'ultrafast', '-g', '5', '-sc_threshold', '0', '-threads', '1',
		'-hls_segment_type', 'fmp4', '-hls_time', '0.5', '-hls_playlist_type', 'vod', '-hls_flags', 'single_file',
		'-hls_segment_filename', join(dir, 'stream.mp4'), '-f', 'hls', playlist,
	]);
	assert.match(await readFile(playlist, 'utf8'), /#EXT-X-BYTERANGE:/);
	return playlist;
}

test('samples a single-file (byte-range) rendition on disk', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'thumbnail-choices-single-'));
	try {
		const playlist = await singleFile(dir);
		const files = await writeThumbnailChoices({ input: playlist, out: dir, durationSeconds: 2, run });
		assert.deepEqual(files, [1, 2, 3, 4, 5].map((n) => `choice_${n}.jpg`));
		const bytes = await Promise.all(files.map((file) => readFile(join(dir, file))));
		assert.equal(new Set(bytes.map((image) => image.toString('base64'))).size, 5, 'the choices span the clip');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('reads only byte ranges of a remote single-file rendition (rendition.internal)', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'thumbnail-choices-remote-'));
	const original = globalThis.fetch;
	try {
		await singleFile(dir);
		const whole = (await readFile(join(dir, 'stream.mp4'))).length;
		const requests: Array<{ path: string; range: string | null }> = [];
		globalThis.fetch = (async (url: URL | string, init?: { headers?: Record<string, string> }) => {
			const path = new URL(String(url)).pathname.split('/').pop()!;
			const range = init?.headers?.range ?? null;
			requests.push({ path, range });
			const body = await readFile(join(dir, path));
			if (!range) return new Response(body);
			const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number);
			return new Response(body.subarray(start, end! + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${body.length}` } });
		}) as typeof fetch;
		const out = join(dir, 'out');
		await exec('mkdir', [out]);
		const files = await writeThumbnailChoices({ input: 'http://rendition.internal/360p/index.m3u8', out, durationSeconds: 2, run });
		assert.equal(files.length, 5);
		const media = requests.filter((r) => r.path === 'stream.mp4');
		assert.ok(media.length > 0 && media.every((r) => r.range), 'every read of stream.mp4 is a range');
		const read = media.reduce((n, r) => n + (Number(/-(\d+)$/.exec(r.range!)![1]) - Number(/=(\d+)-/.exec(r.range!)![1]) + 1), 0);
		assert.ok(read < whole * 2, `read ${read} bytes of a ${whole} byte file`);
	} finally {
		globalThis.fetch = original;
		await rm(dir, { recursive: true, force: true });
	}
});
