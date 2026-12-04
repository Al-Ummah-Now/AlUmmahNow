import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderStudioTitles } from '../container/studio-export.mjs';

async function fakePng(path: string, width: number, height: number) {
	const header = Buffer.alloc(24);
	header.writeUInt32BE(width, 16);
	header.writeUInt32BE(height, 20);
	await writeFile(path, header);
}

const cases = [
	{ name: 'a wide logo beside 400px of wrapped text', width: 1280, height: 720, sizePt: 96, side: 'right', textWidth: 720 },
	{ name: 'a left-anchored 96pt title in a 360px portrait frame', width: 360, height: 640, sizePt: 96, side: 'left', textWidth: 300 },
];

for (const { name, width, height, sizePt, side, textWidth } of cases) {
	test(`title export keeps the RTL box, logo and stripe in frame for ${name}`, async (t) => {
		const dir = await mkdtemp(join(tmpdir(), 'studio-export-layout-'));
		t.after(() => rm(dir, { recursive: true, force: true }));
		let overlay: string[] = [];
		const run = async (command: string, args: string[]) => {
			const output = args.at(-1)!;
			if (command === 'ffmpeg' && output.endsWith('/logo.png')) await fakePng(output, 250, 100);
			if (command === 'magick' && /title-0-0\.png$/.test(output)) {
				const resize = args[args.indexOf('-resize') + 1];
				const cropWidth = /^([0-9]+)x>$/.exec(resize);
				await fakePng(output.slice('PNG32:'.length), Math.min(textWidth, Number(cropWidth?.[1] ?? textWidth)), 400);
			}
			if (output.endsWith('/overlay-0.png')) overlay = args;
		};
		await renderStudioTitles(run, {
			width, height, fps: 30, durationMs: 1000,
			decor: { template: 'bar', accent: '#c75524' },
			titles: [{
				startMs: 0, durationMs: 1000,
				style: { position: 'lowerThird', sizePt, color: '#ffffff', background: '#222222' },
				placement: { side, direction: 'rtl' },
				lines: [{ locale: 'ar', text: 'عنوان طويل', direction: 'rtl' }],
			}],
		}, { dir, source: join(dir, 'source.mp4'), logoPath: join(dir, 'input.png'), output: join(dir, 'output.mp4') });

		const rectangles = overlay.filter((arg) => arg.startsWith('rectangle '));
		assert.equal(rectangles.length, 2);
		const horizontal = (rectangle: string) => {
			const match = /^rectangle (\d+),\d+ (\d+),\d+$/.exec(rectangle);
			assert.ok(match);
			return [Number(match[1]), Number(match[2])];
		};
		const [boxLeft, boxRight] = horizontal(rectangles[0]);
		const [stripeLeft, stripeRight] = horizontal(rectangles[1]);
		const [logoWidth] = overlay[overlay.indexOf('-resize') + 1].split('x').map(Number);
		const [logoLeft] = overlay[overlay.indexOf('-geometry') + 1].split('+').slice(1).map(Number);
		assert.ok(boxLeft >= Math.round(width * 0.05) && boxRight <= Math.round(width * 0.95));
		assert.equal(stripeRight, boxRight);
		assert.ok(logoLeft >= boxLeft && logoWidth <= Math.round(width * 0.2));
		assert.ok(logoLeft + logoWidth <= stripeLeft + 1);
	});
}
