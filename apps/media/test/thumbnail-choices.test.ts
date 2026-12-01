import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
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
		const input = join(dir, 'input.mp4');
		await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=360x640:r=12:d=0.75',
			'-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=12:d=11.25', '-filter_complex', 'concat=n=2:v=1:a=0',
			'-c:v', 'libx264', '-g', '24', '-sc_threshold', '0', '-threads', '2', input]);
		const playlist = join(dir, 'index.m3u8');
		await exec('ffmpeg', ['-v', 'error', '-i', input, '-c', 'copy', '-hls_segment_type', 'fmp4',
			'-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(dir, 'seg_%05d.m4s'), '-f', 'hls', playlist]);
		const files = await writeThumbnailChoices({
			input: playlist, out: dir, durationSeconds: 12,
			run,
		});
		assert.deepEqual(files, [1, 2, 3, 4, 5].map((n) => `choice_${n}.jpg`));
		const bytes = await Promise.all(files.map((file) => readFile(join(dir, file))));
		assert.equal(new Set(bytes.map((image) => image.toString('base64'))).size, 5, 'the choices span the clip');
		for (const file of files) {
			assert.ok((await stat(join(dir, file))).size < 100_000, 'the image is small');
			const dimensions = await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(dir, file)]);
			assert.equal(dimensions.stdout.trim(), '180,320');
		}
		const { stdout } = await exec('ffmpeg', ['-v', 'error', '-i', join(dir, files[0]!), '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
		assert.ok(stdout[0]! > 30, 'the first choice should skip the black lead-in');
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
