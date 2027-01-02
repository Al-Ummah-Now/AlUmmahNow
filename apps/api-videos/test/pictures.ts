/** Whole pictures for tests, as small as their structure allows. `bytes` makes the file exactly that long; `extra` are further parts of it. */
export interface PictureOptions {
	bytes?: number;
	extra?: Uint8Array[];
}

export const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
export const join = (...parts: (Uint8Array | number[])[]): Uint8Array<ArrayBuffer> => Uint8Array.from(parts.flatMap((part) => [...part]));
const be = (value: number, size: number) => Array.from({ length: size }, (_, i) => (value >>> (8 * (size - 1 - i))) & 0xff);
const le = (value: number, size: number) => be(value, size).reverse();

/** Calls `build` with the length of its pixel data that makes the whole file `bytes` long */
function sized(build: (pixels: number) => Uint8Array<ArrayBuffer>, bytes: number | undefined, least: number): Uint8Array<ArrayBuffer> {
	if (!bytes) return build(least);
	const out = build(bytes - build(0).length);
	if (out.length !== bytes) throw new Error(`A picture of ${bytes} bytes can not be made`);
	return out;
}
const pixelData = (length: number) => new Uint8Array(length).fill(0x55);

export const jpegPart = (marker: number, body: Uint8Array | number[]) => join([0xff, marker], be(body.length + 2, 2), body);
export const jpeg = (width = 640, height = 360, { bytes, extra = [] }: PictureOptions = {}) =>
	sized(
		(n) => join([0xff, 0xd8], jpegPart(0xe0, join(ascii('JFIF\0'), [1, 1, 0, 0, 1, 0, 1, 0, 0])), ...extra, jpegPart(0xc0, [8, ...be(height, 2), ...be(width, 2), 1, 1, 0x11, 0]), jpegPart(0xda, [1, 1, 0, 0, 63, 0]), pixelData(n), [0xff, 0xd9]),
		bytes, 4,
	);

export const pngPart = (name: string, body: Uint8Array | number[]) => join(be(body.length, 4), ascii(name), body, [0, 0, 0, 0]);
const PNG_END = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
export const png = (width = 640, height = 360, { bytes, extra = [] }: PictureOptions = {}) =>
	sized((n) => join([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pngPart('IHDR', [...be(width, 4), ...be(height, 4), 8, 6, 0, 0, 0]), ...extra, pngPart('IDAT', pixelData(n)), PNG_END), bytes, 4);

export const webpPart = (name: string, body: Uint8Array | number[]) => join(ascii(name), le(body.length, 4), body, body.length % 2 ? [0] : []);
const webpPixels = (width: number, height: number, n: number) => webpPart('VP8 ', join([0, 0, 0, 0x9d, 0x01, 0x2a], le(width, 2), le(height, 2), pixelData(n)));
/** `flags`: with a VP8X head, which a WebP with further parts has */
export const webp = (width = 640, height = 360, { bytes, extra = [], flags }: PictureOptions & { flags?: number } = {}) =>
	sized(
		(n) => {
			const parts = join(ascii('WEBP'), flags === undefined ? [] : webpPart('VP8X', [flags, 0, 0, 0, ...le(width - 1, 3), ...le(height - 1, 3)]), webpPixels(width, height, n), ...extra);
			return join(ascii('RIFF'), le(parts.length, 4), parts);
		},
		bytes, 4,
	);

export const gif = (width = 4, height = 4, { extra = [] }: PictureOptions = {}) =>
	join(ascii('GIF89a'), le(width, 2), le(height, 2), [0x80, 0, 0, 0, 0, 0, 255, 255, 255], ...extra, [0x2c, 0, 0, 0, 0], le(width, 2), le(height, 2), [0, 2, 2, 0x44, 0x01, 0, 0x3b]);

/** A TIFF block, as Exif has it: an orientation, and a text that says more than that */
export const tiff = (orientation: number, note = '', little = false) => {
	const n = (value: number, size: number) => (little ? le(value, size) : be(value, size));
	return join(ascii(little ? 'II' : 'MM'), n(42, 2), n(8, 4), n(2, 2), n(0x010e, 2), n(2, 2), n(note.length, 4), n(38, 4), n(0x0112, 2), n(3, 2), n(1, 4), n(orientation, 2), [0, 0], n(0, 4), ascii(note));
};
export const has = (file: Uint8Array, text: string) => Buffer.from(file).includes(text);
