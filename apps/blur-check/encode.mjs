// What it costs to make the version with only the women blurred: the real encoder (apps/media/container/women.mjs) on the places
// that measure.py found, in the transcoder's image with four processors. Prints one line of JSON, numbers only.
//
// usage: node encode.mjs <folder with the clips and their .json> <folder with women.mjs>
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const [clips, encoder] = process.argv.slice(2);
const { masks, maskSize, womenArgs } = await import(resolve(encoder, 'women.mjs'));
/** Each clip so often, one after the other: FFmpeg's start would count too much in a short one */
const TIMES = 6;
/** Of everything in this container, in seconds */
const cpu = () => Number(/usage_usec (\d+)/.exec(readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8'))[1]) / 1e6;

const out = {};
// Read in the size that the best one is made from: with 720p two sizes are made, with 1080p three. The clips are smaller, and enlarged for it
for (const file of readdirSync(clips).filter((name) => name.endsWith('.json')).sort()) for (const height of [720, 1080]) {
	const { seconds, tracks } = JSON.parse(readFileSync(join(clips, file), 'utf8'));
	const name = file.slice(0, -5);
	const folder = mkdtempSync(join(tmpdir(), 'encode-'));
	const input = join(folder, 'in.mp4');
	execFileSync('ffmpeg', ['-v', 'error', '-stream_loop', String(TIMES - 1), '-t', String(seconds * TIMES), '-i', join(clips, `${name}.mp4`), '-vf', `scale=-2:${height}`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-an', input]);
	const [width, height] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', input], { encoding: 'utf8' }).trim().split(',').map(Number);
	const source = { width, height };
	const again = Array.from({ length: TIMES }, (_, i) => tracks.map((k) => ({ ...k, at: k.at.map((t) => t + i * seconds * 1000) }))).flat();
	const length = seconds * TIMES;
	const [from, used] = [process.hrtime.bigint(), cpu()];
	const run = spawn('ffmpeg', ['-v', 'error', ...womenArgs({ input, out: folder, source })], { stdio: ['pipe', 'inherit', 'inherit'] });
	const closed = once(run, 'close');
	run.stdin.on('error', () => undefined);
	for (const mask of masks({ tracks: again }, { size: maskSize(source), source, durationMs: length * 1000 })) {
		if (!run.stdin.write(mask)) await Promise.race([once(run.stdin, 'drain'), closed]);
	}
	run.stdin.end();
	const [code] = await closed;
	if (code) throw new Error(`FFmpeg ended with ${code}`);
	(out[name] ??= {})[`${height}p`] = { seconds: Math.round(length), blurred: tracks.filter((k) => k.blur.some(Boolean)).length, wall_a_second: +(Number(process.hrtime.bigint() - from) / 1e9 / length).toFixed(3), cpu_a_second: +((cpu() - used) / length).toFixed(3) };
	rmSync(folder, { recursive: true });
}
process.stdout.write(`${JSON.stringify(out)}\n`);
