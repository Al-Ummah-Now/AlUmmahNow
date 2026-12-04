import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { renderStudioTitles } from '../container/studio-export.mjs';
import { studioClipSource } from '../src/studio-render';

const settings = { width: 64, height: 48, fps: 30, titles: [] };
const exec = promisify(execFile);
const toolsPresent = ['ffmpeg', 'ffprobe'].every((command) => spawnSync(command, ['-version']).status === 0);

test('timeline rendering uses an independently seeked input per clip, with gaps and bounded audio tempo', async () => {
	const commands: [string, string[]][] = [];
	const run = async (name: string, args: string[]) => {
		commands.push([name, args]);
		return args.at(-1) === 'primary.mp4' ? '1' : '';
	};
	await renderStudioTitles(run, {
		...settings, durationMs: 6750,
		clips: [
			{ source: 0, inMs: 8000, outMs: 9000, timelineStartMs: 0, durationMs: 250, speed: 4, volume: 1 },
			{ source: 0, inMs: 1000, outMs: 2000, timelineStartMs: 750, durationMs: 4000, speed: 0.25, volume: 0.5 },
			{ source: 2, inMs: 2500, outMs: 4500, timelineStartMs: 4750, durationMs: 2000, speed: 1, volume: 1 },
		],
	}, { dir: '.', source: 'primary.mp4', inputs: ['primary.mp4', 'unused.mp4', 'silent.mp4'], logoPath: undefined, output: 'export.mp4' });
	assert.deepEqual(commands.filter(([name]) => name === 'ffprobe').map(([, args]) => args.at(-1)), ['primary.mp4', 'silent.mp4']);
	const args = commands.at(-1)![1];
	assert.deepEqual(args.slice(4, args.indexOf('-filter_complex')), [
		'-threads', '1', '-ss', '8.000', '-to', '9.000', '-i', 'primary.mp4',
		'-threads', '1', '-ss', '1.000', '-to', '2.000', '-i', 'primary.mp4',
		'-threads', '1', '-ss', '2.500', '-to', '4.500', '-i', 'silent.mp4',
	]);
	const filters = args[args.indexOf('-filter_complex') + 1];
	assert.match(filters, /\[0:v:0\]setpts=.*\[1:v:0\]setpts=.*\[2:v:0\]setpts=/);
	assert.match(filters, /\[0:v:0\]setpts=PTS\/4,[^;]*fps=30:start_time=0/);
	assert.match(filters, /\[0:a:0\]aresample=48000:async=1:first_pts=0,atempo=2,atempo=2/);
	assert.match(filters, /\[1:a:0\].*atempo=0\.5,atempo=0\.5,volume=0\.5/);
	assert.match(filters, /color=c=black:.*:d=0\.500/);
	assert.match(filters, /anullsrc=r=48000:cl=stereo:d=0\.500\[a1\]/);
	assert.match(filters, /anullsrc=r=48000:cl=stereo:d=2\.000\[a3\]/);
	assert.match(filters, /concat=n=4:v=1:a=1\[base\]\[sound\]/);
});

test('reorders two ranges of the same video in a real export', { skip: !toolsPresent }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), 'studio-reorder-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const source = join(dir, 'source.mp4');
	const output = join(dir, 'timeline.mp4');
	await exec('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x48:r=30:d=1',
		'-f', 'lavfi', '-i', 'color=blue:s=64x48:r=30:d=1', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0',
		'-c:v', 'libx264', '-g', '30', source]);
	await renderStudioTitles(async (command: string, args: string[]) => (await exec(command, args)).stdout, {
		...settings, durationMs: 2000,
		clips: [
			{ source: 0, inMs: 1000, outMs: 2000, timelineStartMs: 0, durationMs: 1000, speed: 1, volume: 1 },
			{ source: 0, inMs: 0, outMs: 1000, timelineStartMs: 1000, durationMs: 1000, speed: 1, volume: 1 },
		],
	}, { dir, source, logoPath: undefined, output });
	const sample = async (time: string) => {
		const { stdout } = await exec('ffmpeg', ['-loglevel', 'error', '-ss', time, '-i', output,
			'-vf', 'scale=1:1,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', '-threads', '1', '-'], { encoding: 'buffer' });
		return stdout;
	};
	const first = await sample('0.5');
	const second = await sample('1.5');
	assert.ok(first[2] > 200 && first[0] < 55, 'later blue range is first');
	assert.ok(second[0] > 200 && second[2] < 55, 'earlier red range is second');
});

test('the container source route serves only bound secondary inputs', async () => {
	const sources = [null, { videoId: 'selected', choice: 'original' as const }, null];
	const serve = async (source: { videoId: string; choice?: string }) => new Response(JSON.stringify(source));
	assert.deepEqual(await (await studioClipSource('/sources/1', sources, serve)).json(), { videoId: 'selected', choice: 'original' });
	for (const path of ['/sources/0', '/sources/01', '/sources/2', '/sources/9', '/sources/-1']) {
		assert.equal((await studioClipSource(path, sources, serve)).status, 404);
	}
});
