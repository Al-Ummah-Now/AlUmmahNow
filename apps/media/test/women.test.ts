/** The version with only the women blurred (container/women.mjs): where it blurs, when, and that nothing of her is left there. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maskSize, masks, MASKS_A_SECOND, stretches, womenArgs, womenSizes } from '../container/women.mjs';

const source = { width: 1280, height: 720 };
const size = maskSize(source);
type Track = { at: number[]; box: number[][]; blur: boolean[] };
const all = (tracks: Track[], durationMs: number, whole: object[] = []): Buffer[] => [...masks({ tracks, whole }, { size, source, durationMs })];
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
	it('a place at the edge or outside of the picture, and all of it where a person decided so', () => {
		const list = all([{ at: [0, 200], box: [[-0.2, -0.2, 0.1, 0.1], [0.95, 0.95, 1.3, 1.3]], blur: [true, true] }], 1000, [{ from: 500, to: 700 }]);
		assert.ok(list.every((m) => m.length === size.width * size.height));
		assert.ok(list[5]!.every((v) => v === 255) && list[6]!.every((v) => v === 255));
		assert.equal(list[8]!.some(Boolean), false);
	});
});

describe('the sizes', () => {
	it('360p and 720p, in the shape of the video and never above its own', () => {
		const names = (width: number, height: number) => womenSizes({ width, height }).map((s: { name: string; width: number; height: number }) => `${s.name} ${s.width}x${s.height}`);
		assert.deepEqual(names(1920, 1080), ['360p 640x360', '720p 1280x720']);
		assert.deepEqual(names(1080, 1920), ['360p 360x640', '720p 720x1280']);
		assert.deepEqual(names(854, 480), ['360p 640x360']);
		assert.deepEqual(names(320, 240), ['360p 320x240']);
	});
});

const noFfmpeg = spawnSync('ffmpeg', ['-version']).status !== 0;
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
