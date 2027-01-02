/** lib/media/clean-picture.ts: an uploaded picture is stored as it was written anew. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join as path } from 'node:path';
import { cleanPicture, type CleanPicture } from '../src/lib/media/clean-picture';
import { imageSize } from '../src/lib/thumbnail/shape';
import { gifInfo } from '../src/lib/media/gif-info';
import { ascii, gif, has, join, jpeg, jpegPart, png, pngPart, tiff, webp, webpPart } from './pictures';

const NOTE = 'a note beside the picture';
const note = ascii(NOTE);
const exif = (orientation: number, little = false) => jpegPart(0xe1, join(ascii('Exif\0\0'), tiff(orientation, NOTE, little)));
const profile = (name: string) => join(ascii(name), [1, 1], ascii('colour profile'));

/** Written anew: no note, the same size, and nothing left to do the second time. */
function clean(file: Uint8Array): CleanPicture {
	const picture = cleanPicture(file);
	assert.ok(picture);
	assert.equal(has(picture.bytes, NOTE), false);
	assert.equal(picture.changed, true);
	assert.deepEqual(imageSize(picture.bytes), imageSize(file));
	const again = cleanPicture(picture.bytes);
	assert.equal(again?.changed, false);
	assert.deepEqual(again?.bytes, picture.bytes);
	return picture;
}

describe('a picture written anew', () => {
	it('JPEG: the picture, its colours and its orientation stay, and nothing else', () => {
		for (const little of [false, true]) {
			const colours = [jpegPart(0xe2, profile('ICC_PROFILE\0')), jpegPart(0xee, join(ascii('Adobe'), [0, 100, 0, 0, 0, 0, 1]))];
			const before = jpeg(640, 360, { extra: [exif(6, little), jpegPart(0xe1, join(ascii('http://ns.adobe.com/xap/1.0/\0'), note)), ...colours, jpegPart(0xe2, join(ascii('MPF\0'), note)), jpegPart(0xed, note), jpegPart(0xfe, note)] });
			const { bytes, type, ext } = clean(join(before, note));
			assert.deepEqual([type, ext], ['image/jpeg', 'jpg']);
			const wanted = jpeg(640, 360, { extra: [jpegPart(0xe1, join(ascii('Exif\0\0'), [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0])), ...colours] });
			assert.deepEqual(bytes, wanted);
		}
	});

	it('JPEG: one that stands upright needs no Exif; one cut off in its last scan is shown, so it is taken', () => {
		assert.deepEqual(clean(jpeg(640, 360, { extra: [exif(1)] })).bytes, jpeg());
		assert.deepEqual(cleanPicture(jpeg().subarray(0, -2))?.bytes, jpeg());
		// Written between its parts, where browsers pass over it
		assert.deepEqual(cleanPicture(jpeg(640, 360, { extra: [note] }))?.bytes, jpeg());
	});

	it('PNG: transparency, colours and animation stay, texts go', () => {
		const shown = [pngPart('iCCP', profile('p\0')), pngPart('acTL', [0, 0, 0, 1, 0, 0, 0, 0]), pngPart('tRNS', [0])];
		const said = [pngPart('tEXt', note), pngPart('iTXt', note), pngPart('zTXt', note), pngPart('tIME', note), pngPart('caBX', note)];
		assert.deepEqual(clean(join(png(640, 360, { extra: [...shown, ...said] }), note)).bytes, png(640, 360, { extra: shown }));
		const turned = clean(png(640, 360, { extra: [pngPart('eXIf', tiff(8, NOTE))] })).bytes;
		assert.ok(has(turned, 'eXIf'));
		assert.equal(cleanPicture(png(640, 360, { extra: [pngPart('CgBI', [0])] })), null);
	});

	it('GIF: its frames, their times and how often it repeats stay', () => {
		const repeats = join([0x21, 0xff, 11], ascii('NETSCAPE2.0'), [3, 1, 0, 0, 0]);
		const time = [0x21, 0xf9, 4, 0, 50, 0, 0, 0];
		const comment = join([0x21, 0xfe, note.length], note, [0]);
		const program = join([0x21, 0xff, 11], ascii('XMP DataXMP'), [note.length], note, [0]);
		const before = join(gif(4, 4, { extra: [repeats, comment, program, Uint8Array.from(time)] }), note);
		const { bytes } = cleanPicture(before)!;
		assert.deepEqual(bytes, gif(4, 4, { extra: [repeats, Uint8Array.from(time)] }));
		assert.deepEqual(gifInfo(bytes), gifInfo(before));
		assert.equal(cleanPicture(bytes)?.changed, false);
	});

	it('WebP: transparency, colours and animation stay; its head no longer names what went', () => {
		const ALPHA = 0x10, ICC = 0x20, EXIF = 0x08, XMP = 0x04;
		const shown = [webpPart('ICCP', profile('icc')), webpPart('ALPH', [1, 2, 3])];
		const before = webp(640, 360, { flags: ALPHA | ICC | EXIF | XMP, extra: [...shown, webpPart('EXIF', tiff(1, NOTE)), webpPart('XMP ', note), webpPart('NOTE', note)] });
		assert.deepEqual(clean(join(before, note)).bytes, webp(640, 360, { flags: ALPHA | ICC, extra: shown }));
		const turned = clean(webp(640, 360, { flags: EXIF, extra: [webpPart('EXIF', tiff(3, NOTE))] })).bytes;
		assert.equal(turned[20], EXIF);
		const frame = (...parts: Uint8Array[]) => webpPart('ANMF', join(new Uint8Array(16), webpPart('VP8L', [0x2f, 1, 2, 3]), ...parts));
		const moving = (...parts: Uint8Array[]) => webp(640, 360, { flags: 0x02, extra: [webpPart('ANIM', [0, 0, 0, 0, 2, 0]), frame(...parts), frame()] });
		assert.deepEqual(clean(moving(webpPart('NOTE', note))).bytes, moving());
		assert.equal(clean(webp(640, 360, { extra: [webpPart('XMP ', note)] })).type, 'image/webp');
	});

	it('what only begins like a picture is none', () => {
		const begins = [jpeg(), png(), gif(), webp()].map((file) => file.subarray(0, 12));
		for (const file of [...begins, ...begins.map((b) => join(b, note)), ascii('<html></html>'), ascii('RIFF\0\0\0\0WAVEfmt '), new Uint8Array(), new Uint8Array(64)]) assert.equal(cleanPicture(file), null);
	});

	it('every place that stores a picture stores one that was written anew', () => {
		const src = path(__dirname, '../src');
		// An ad's media is checked and written anew on its own (lib/ads)
		const raw = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.startsWith('lib/ads/') && /\bputImageFile\b/.test(readFileSync(path(src, file), 'utf8')));
		assert.deepEqual(raw, ['lib/media/imageFiles.ts']);
	});
});
