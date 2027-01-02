/** The version with only the women blurred (container/women.mjs): where it blurs, when, and that nothing of her is left there. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegArgs, ladderFor } from '../container/ladder.mjs';
import { maskSize, masks, MASKS_A_SECOND, stretches, womenArgs } from '../container/women.mjs';

const source = { width: 1280, height: 720 };
const size = maskSize(source);
type Track = { at: number[]; box: number[][]; blur: boolean[] };
const all = (tracks: Track[], durationMs: number): Buffer[] => [...masks({ tracks }, { size, source, durationMs })];
/** The mask at this moment and place (0 to 1) */
const at = (list: Buffer[], ms: number, x: number, y: number) => list[Math.floor((ms * MASKS_A_SECOND) / 1000)]![Math.floor(y * size.height) * size.width + Math.floor(x * size.width)];
const BOX = [0.4, 0.3, 0.6, 0.7];

describe('where it blurs', () => {
	it('her whole place with a margin, from a look before the first to a look after the last, and nothing else', () => {
		const list = all([{ at: [1000, 1200, 1400], box: [BOX, BOX, BOX], blur: [true, true, true] }], 3000);
		for (const ms of [800, 1000, 1300, 1599]) for (const [x, y] of [[0.5, 0.5], [0.4, 0.3], [0.6, 0.7], [0.385, 0.27]] as const) assert.equal(at(list, ms, x, y), 255, `${ms} ${x} ${y}`);
		for (const ms of [0, 700, 1700, 2900]) assert.equal(list[ms / 100]!.some(Boolean), false, String(ms));
		assert.equal(at(list, 1200, 0.1, 0.5), 0);
		assert.equal(list.length, 31, 'one more than the video needs');
	});
	it('all of her way between two looks, also over a gap', () => {
		const list = all([{ at: [0, 1000], box: [[0, 0.3, 0.1, 0.7], [0.9, 0.3, 1, 0.7]], blur: [true, true] }], 1000);
		for (let ms = 0; ms < 1000; ms += 100) for (const t of [ms, ms + 99]) assert.equal(at(list, ms, Math.min(0.99, 0.05 + 0.9 * (t / 1000)), 0.5), 255, `${ms} ${t}`);
	});
	it('until the next look where only one of two says so, and nobody who is not to be blurred', () => {
		assert.deepEqual(stretches({ tracks: [{ at: [0, 200, 400, 600], box: [BOX, BOX, BOX, BOX], blur: [false, true, false, false] }] }).map((s: { from: number; to: number }) => [s.from, s.to]), [[0, 200], [200, 400]]);
		assert.equal(all([{ at: [0, 200], box: [BOX, BOX], blur: [false, false] }], 400).some((m) => m.some(Boolean)), false);
	});
	it('a place that a person marked for a time: a little more than was marked, and nothing else', () => {
		const list = all([{ at: [2000, 22_000], box: [BOX, BOX], blur: [true, true] }], 60_000);
		for (const ms of [2000, 12_000, 21_900]) for (const [x, y] of [[0.5, 0.5], [0.385, 0.27], [0.615, 0.73]] as const) assert.equal(at(list, ms, x, y), 255, `${ms} ${x} ${y}`);
		for (const ms of [1700, 22_300]) assert.equal(list[ms / 100]!.some(Boolean), false, String(ms));
		assert.equal(at(list, 12_000, 0.1, 0.5), 0);
	});
	it('to her last look, also when the length of the video was told too short', () => {
		const list = all([{ at: [2000, 2600], box: [BOX, BOX], blur: [true, true] }], 1000);
		for (const ms of [2000, 2700]) assert.equal(at(list, ms, 0.5, 0.5), 255, String(ms));
	});
	it('a place at the edge or outside of the picture', () => {
		const list = all([{ at: [0, 200], box: [[-0.2, -0.2, 0.1, 0.1], [0.95, 0.95, 1.3, 1.3]], blur: [true, true] }], 1000);
		assert.ok(list.every((m) => m.length === size.width * size.height));
		assert.equal(list[8]!.some(Boolean), false);
	});
});

// Never left out on CI
it('the masks begin a thousandth of a second before the picture, as the times of both are rounded, and never before 0', () => {
	const filter = (start?: number) => { const args: string[] = womenArgs({ input: 'in.mp4', out: 'out', source, start }); return args[args.indexOf('-filter_complex') + 1]!; };
	for (const [start, from] of [[0.066667, 0.065667], [1, 0.999], [0, 0], [undefined, 0]] as const) {
		const shift = /^\[1:v\]settb=AVTB,setpts=PTS\+([\d.e-]+)\/TB\[places\];/.exec(filter(start))?.[1];
		assert.ok(Math.abs(Number(shift) - from) < 1e-9, `${start}: ${shift}`);
	}
});

const noFfmpeg = !process.env.CI && spawnSync('ffmpeg', ['-version']).status !== 0;
describe('its times', { skip: noFfmpeg && 'no ffmpeg' }, () => {
	const ffmpeg = (args: string[], input?: Buffer) => {
		const done = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, maxBuffer: 1 << 28 });
		assert.equal(done.status, 0, String(done.stderr));
		return done.stdout;
	};
	const stream = (file: string, of: 'v' | 'a') => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-select_streams', of, '-show_entries', 'stream=start_time,has_b_frames', '-of', 'json', file], { encoding: 'utf8' })).streams[0] as { start_time: string; has_b_frames: number };
	/** When the picture is white for the first time, and when the beep begins */
	const flash = (file: string) => Number(execFileSync('ffprobe', ['-v', 'error', '-f', 'lavfi', '-i', `movie=${file}:format_opts=allowed_extensions=ALL,signalstats`, '-show_entries', 'frame=pts_time:frame_tags=lavfi.signalstats.YAVG', '-of', 'csv=p=0'], { encoding: 'utf8' })
		.trim().split('\n').map((l) => l.split(',')).find(([, light]) => Number(light) > 100)![0]);
	const beep = (file: string) => {
		const pcm = ffmpeg(['-allowed_extensions', 'ALL', '-i', file, '-map', '0:a', '-ac', '1', '-ar', '48000', '-f', 's16le', '-']);
		for (let i = 0; i < pcm.length / 2; i++) if (Math.abs(pcm.readInt16LE(i * 2)) > 3000) return Number(stream(file, 'a').start_time) + i / 48_000;
		return NaN;
	};
	const shape = { width: 640, height: 360 };

	it('are those of the clear version to the hundredth of a second, whichever of picture and sound begins later', () => {
		const dir = mkdtempSync(join(tmpdir(), 'women-times-'));
		try {
			// Ours, and one of an encoder without B-frames
			for (const [sound, picture, preset] of [[0, 0, 'veryfast'], [0.2, 0, 'veryfast'], [0.5, 0, 'veryfast'], [0, 0.5, 'veryfast'], [0.5, 0, 'ultrafast'], [0, 0, 'ultrafast']] as const) {
				const what = `${sound} ${picture} ${preset}`;
				const [source, clear, out] = ['source.mp4', 'clear', 'out'].map((name) => join(dir, what.replaceAll(' ', '-') + name)) as [string, string, string];
				ffmpeg(['-itsoffset', String(picture), '-f', 'lavfi', '-i', `color=black:s=640x360:r=25:d=${3 - picture},drawbox=c=white:t=fill:enable='between(t,${1.999 - picture},${2.1 - picture})'`,
					'-itsoffset', String(sound), '-f', 'lavfi', '-i', `aevalsrc='if(between(t,${2 - sound},${2.1 - sound}),0.8*sin(6283*t),0)':s=48000:d=${3 - sound}`, '-c:v', 'libx264', '-c:a', 'aac', source]);
				const rungs = ladderFor(shape);
				for (const folder of [clear, out]) for (const name of ['audio', ...rungs.map((r) => r.name)]) mkdirSync(join(folder, name), { recursive: true });
				ffmpeg(ffmpegArgs({ input: source, out: clear, rungs, hasAudio: true, preset }).slice(3));
				const [input, audio] = [join(clear, '360p/index.m3u8'), join(clear, 'audio/index.m3u8')];
				const { start_time, has_b_frames } = stream(input, 'v');
				ffmpeg(womenArgs({ input, audio, out, source: shape, start: Number(start_time), reorders: has_b_frames !== 0 }), Buffer.concat([...masks({ tracks: [] }, { size: maskSize(shape), source: shape, durationMs: 3000 })]));
				const made = [join(out, '360p/index.m3u8'), join(out, 'audio/index.m3u8')] as const;
				// Its own clock too: the separate sound tracks are copied beside it as they are
				assert.ok(Math.abs(flash(made[0]) - flash(input)) < 0.01, `picture ${what}: ${flash(made[0])} ${flash(input)}`);
				assert.ok(Math.abs(beep(made[1]) - beep(audio)) < 0.01, `sound ${what}: ${beep(made[1])} ${beep(audio)}`);
				const lengths = (file: string) => readFileSync(file, 'utf8').match(/EXTINF:[\d.]+/g);
				assert.deepEqual(lengths(made[0]), lengths(input), `cut at the same places ${what}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('the version has the pictures of the clear one, no more and no fewer, when the masks end before or after them', () => {
		const dir = mkdtempSync(join(tmpdir(), 'women-length-'));
		try {
			const input = join(dir, 'in.mp4');
			ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=2', '-c:v', 'libx264', input]);
			for (const durationMs of [500, 2000, 6000]) {
				ffmpeg(womenArgs({ input, out: dir, source: shape }), Buffer.concat([...masks({ tracks: [] }, { size: maskSize(shape), source: shape, durationMs })]));
				assert.equal(execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', join(dir, '360p/index.m3u8')], { encoding: 'utf8' }).trim().split('\n')[0], '50', String(durationMs));
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('with nobody to blur no picture is blurred, from the first one on, at any rate', () => {
		const dir = mkdtempSync(join(tmpdir(), 'women-first-'));
		try {
			for (const [rate, preset] of [['25', 'veryfast'], ['30', 'veryfast'], ['24000/1001', 'veryfast'], ['12', 'veryfast'], ['30', 'ultrafast']] as const) {
				const [source, clear, out] = ['source.mp4', 'clear', 'out'].map((name) => join(dir, `${rate.replace('/', '-')}-${preset}-${name}`)) as [string, string, string];
				// Fine squares: a blurred picture has hardly any difference left
				ffmpeg(['-f', 'lavfi', '-i', `color=white:s=640x360:r=${rate}:d=1,format=gray,geq=lum='255*mod(floor(X/16)+floor(Y/16),2)',format=yuv420p`, '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-c:a', 'aac', source]);
				const rungs = ladderFor(shape);
				for (const folder of [clear, out]) for (const name of ['audio', ...rungs.map((r) => r.name)]) mkdirSync(join(folder, name), { recursive: true });
				ffmpeg(ffmpegArgs({ input: source, out: clear, rungs, hasAudio: true, preset }).slice(3));
				const [input, audio] = [join(clear, '360p/index.m3u8'), join(clear, 'audio/index.m3u8')];
				const { start_time, has_b_frames } = stream(input, 'v');
				ffmpeg(womenArgs({ input, audio, out, source: shape, start: Number(start_time), reorders: has_b_frames !== 0 }), Buffer.concat([...masks({ tracks: [] }, { size: maskSize(shape), source: shape, durationMs: 1000 })]));
				const dark = execFileSync('ffprobe', ['-v', 'error', '-f', 'lavfi', '-i', `movie=${join(out, '360p/index.m3u8')}:format_opts=allowed_extensions=ALL,signalstats`, '-show_entries', 'frame_tags=lavfi.signalstats.YLOW,lavfi.signalstats.YHIGH', '-of', 'csv=p=0'], { encoding: 'utf8' })
					.trim().split('\n').map((l) => l.split(',').map(Number)).map(([a, b]) => Math.abs(a! - b!));
				assert.ok(dark.length >= 12);
				assert.deepEqual(dark.flatMap((c, i) => (c < 150 ? [i] : [])), [], `${rate} ${preset}, which begins at ${start_time}`);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('the blur begins with the first picture, which is not at 0', () => {
		const dir = mkdtempSync(join(tmpdir(), 'women-start-'));
		try {
			const input = join(dir, 'in.mp4');
			ffmpeg(['-f', 'lavfi', '-i', "color=white:s=640x360:r=25:d=3,format=gray,geq=lum='255*mod(floor(X/16)+floor(Y/16),2)',format=yuv420p", '-c:v', 'libx264', '-output_ts_offset', '1', input]);
			const start = Number(stream(input, 'v').start_time);
			assert.ok(start >= 1);
			ffmpeg(womenArgs({ input, out: dir, source: shape, start }), Buffer.concat([...masks({ tracks: [{ at: [1000, 1400], box: [[0, 0, 1, 1], [0, 0, 1, 1]], blur: [true, true] }] }, { size: maskSize(shape), source: shape, durationMs: 3000 })]));
			const keys = execFileSync('ffprobe', ['-v', 'error', '-allowed_extensions', 'ALL', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', join(dir, '360p/index.m3u8')], { encoding: 'utf8' });
			assert.deepEqual([...new Set(keys.match(/[\d.]+/g))].map((t) => Math.round((Number(t) - start) * 100) / 100), [0, 2], 'a key frame every two seconds');
			const contrast = execFileSync('ffprobe', ['-v', 'error', '-f', 'lavfi', '-i', `movie=${join(dir, '360p/index.m3u8')}:format_opts=allowed_extensions=ALL,signalstats`, '-show_entries', 'frame=pts_time:frame_tags=lavfi.signalstats.YMAX,lavfi.signalstats.YMIN', '-of', 'csv=p=0'], { encoding: 'utf8' })
				.trim().split('\n').map((l) => l.split(',').map(Number)).map(([t, a, b]) => [t! - start, Math.abs(a! - b!)] as const);
			const blurredAt = contrast.filter(([, c]) => c < 60).map(([t]) => t);
			assert.ok(Math.abs(blurredAt[0]! - 0.8) < 0.05 && Math.abs(blurredAt.at(-1)! - 1.56) < 0.05, `${blurredAt[0]} ${blurredAt.at(-1)}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the picture', { skip: noFfmpeg && 'no ffmpeg' }, () => {
	it('has nothing of her left where she is, is as it was elsewhere, and its sound is the same', () => {
		const dir = mkdtempSync(join(tmpdir(), 'women-'));
		try {
			const input = join(dir, 'in.mp4');
			// Fine black and white squares: any detail that stays is seen
			execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "color=white:s=640x360:r=25:d=3,format=gray,geq=lum='255*mod(floor(X/16)+floor(Y/16),2)',format=yuv420p", '-f', 'lavfi', '-i', 'sine=d=3', '-c:v', 'libx264', '-crf', '10', '-c:a', 'aac', input]);
			const shape = { width: 640, height: 360 };
			const args = womenArgs({ input, audio: input, out: dir, source: shape });
			const places = { tracks: [{ at: [1000, 1800], box: [BOX, BOX], blur: [true, true] }] };
			const done = spawnSync('ffmpeg', ['-v', 'error', ...args], { input: Buffer.concat([...masks(places, { size: maskSize(shape), source: shape, durationMs: 3000 })]) });
			assert.equal(done.status, 0, String(done.stderr));
			const list = join(dir, '360p', 'index.m3u8');
			assert.ok(existsSync(list));
			const contrast = (ms: number, [x0, y0, x1, y1]: number[]) => {
				const raw = execFileSync('ffmpeg', ['-v', 'error', '-allowed_extensions', 'ALL', '-i', list, '-ss', String(ms / 1000), '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1e7 });
				let [low, high] = [255, 0];
				for (let y = Math.ceil(y0! * 360); y < y1! * 360; y++) for (let x = Math.ceil(x0! * 640); x < x1! * 640; x++) [low, high] = [Math.min(low, raw[y * 640 + x]!), Math.max(high, raw[y * 640 + x]!)];
				return high - low;
			};
			for (const ms of [840, 1400, 1960]) assert.ok(contrast(ms, BOX) < 40, `${ms}: ${contrast(ms, BOX)}`);
			for (const ms of [400, 2400]) assert.ok(contrast(ms, BOX) > 180, String(ms));
			assert.ok(contrast(1400, [0.02, 0.1, 0.2, 0.9]) > 180, 'beside her');
			const sound = (from: string) => execFileSync('ffmpeg', ['-v', 'error', '-allowed_extensions', 'ALL', '-i', from, '-map', '0:a:0', '-c', 'copy', '-f', 'adts', '-']);
			const was = execFileSync('ffmpeg', ['-v', 'error', '-i', input, '-map', '0:a:0', '-c', 'copy', '-f', 'adts', '-']);
			assert.ok(sound(join(dir, 'master.m3u8')).equals(was), 'copied');
			assert.match(readFileSync(join(dir, 'master.m3u8'), 'utf8'), /RESOLUTION=640x360/);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
});
