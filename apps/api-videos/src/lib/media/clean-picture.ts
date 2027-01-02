/**
 * A picture a person uploads, written anew before it is stored: only what shows the picture is taken over, so the stored
 * file is that and nothing else. What is taken over stays byte for byte: the pixels, colour profile, transparency,
 * animation and its loop. Of Exif only the orientation stays, in a block of its own. Nothing is decoded or compressed again.
 *
 * Every upload goes through here (imageFiles.ts putPicture, thumbnail/store.ts); what was stored before it, by the job
 * `images.write-anew` (stored-pictures.ts). Null: not a whole JPEG, PNG, GIF or WebP.
 */
export type PictureType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
export interface CleanPicture {
	type: PictureType;
	ext: 'jpg' | 'png' | 'gif' | 'webp';
	bytes: Uint8Array<ArrayBuffer>;
	/** Something was left out */
	changed: boolean;
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' } as const;
const text = (b: Uint8Array, at: number, length: number) => String.fromCharCode(...b.subarray(at, at + length));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function joined(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** The orientation (2 to 8) that a TIFF block names, or null: none, or as it is. */
function orientationOf(tiff: Uint8Array): number | null {
	if (tiff.length < 14) return null;
	const order = text(tiff, 0, 2);
	if (order !== 'II' && order !== 'MM') return null;
	const little = order === 'II';
	const data = view(tiff);
	const at = data.getUint32(4, little);
	if (at + 2 > tiff.length) return null;
	const entries = data.getUint16(at, little);
	for (let i = 0; i < entries; i++) {
		const entry = at + 2 + i * 12;
		if (entry + 12 > tiff.length) return null;
		if (data.getUint16(entry, little) !== 0x0112) continue;
		const value = data.getUint16(entry + 8, little);
		return value >= 2 && value <= 8 ? value : null;
	}
	return null;
}

/** A TIFF block that names an orientation and nothing else. */
const orientationOnly = (orientation: number) =>
	Uint8Array.of(0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0);

const EXIF = Uint8Array.of(0x45, 0x78, 0x69, 0x66, 0, 0);
const withoutExifMark = (b: Uint8Array) => (text(b, 0, 6) === 'Exif\0\0' ? b.subarray(6) : b);

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

const standsAlone = (marker: number) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
const isFrame = (marker: number) => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
/** Frames, tables and scans: what a decoder reads */
const isPicture = (marker: number) => marker >= 0xc0 && marker <= 0xdf;

/** The next marker's first byte from `at` on, past bytes that belong to none. -1: there is none. */
function nextMarker(b: Uint8Array, at: number): number {
	for (let i = b.indexOf(0xff, at); i >= 0 && i + 1 < b.length; i = b.indexOf(0xff, i + 1)) {
		const marker = b[i + 1]!;
		if (marker !== 0x00 && marker !== 0xff && !standsAlone(marker)) return i;
	}
	return -1;
}

function jpeg(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
	const head: Uint8Array[] = [];
	const rest: Uint8Array[] = [];
	let orientation: number | null = null;
	let frame = false;
	let scans = 0;
	let i = nextMarker(b, 2);
	while (i >= 0 && b[i + 1] !== 0xd9) {
		const marker = b[i + 1]!;
		if (marker === 0xd8) return null;
		const length = ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0);
		let end = i + 2 + length;
		if (length < 2 || end > b.length) return null;
		const body = b.subarray(i + 4, end);
		if (marker === 0xda) {
			if (!frame) return null;
			scans++;
			const next = nextMarker(b, end);
			// Cut off in its last scan: browsers show what there is of it
			end = next < 0 ? b.length : next;
		}
		if (marker === 0xe0) {
			// The size and density, without the small picture that may follow them
			if (text(body, 0, 5) === 'JFIF\0' && body.length >= 14 && !head.length) head.push(Uint8Array.of(0xff, 0xe0, 0, 16), body.subarray(0, 12), Uint8Array.of(0, 0));
		} else if (marker === 0xe1) {
			if (text(body, 0, 4) === 'Exif') orientation ??= orientationOf(body.subarray(6));
		} else if (marker === 0xe2 ? text(body, 0, 12) === 'ICC_PROFILE\0' : marker === 0xee ? text(body, 0, 5) === 'Adobe' : isPicture(marker)) {
			// Adobe's says how the colours are stored
			rest.push(b.subarray(i, end));
			frame ||= isFrame(marker);
		}
		i = nextMarker(b, end);
	}
	if (!scans) return null;
	const turned = orientation ? [Uint8Array.of(0xff, 0xe1, 0, 34), EXIF, orientationOnly(orientation)] : [];
	return joined([Uint8Array.of(0xff, 0xd8), ...head, ...turned, ...rest, Uint8Array.of(0xff, 0xd9)]);
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const PNG_KEPT = new Set(['IHDR', 'PLTE', 'IDAT', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'pHYs', 'hIST', 'acTL', 'fcTL', 'fdAT']);

function crc32(b: Uint8Array): number {
	let crc = ~0;
	for (const byte of b) {
		crc ^= byte;
		for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
	}
	return ~crc >>> 0;
}

function pngChunk(name: string, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(body.length + 12);
	const data = view(out);
	data.setUint32(0, body.length);
	out.set([...name].map((c) => c.charCodeAt(0)), 4);
	out.set(body, 8);
	data.setUint32(body.length + 8, crc32(out.subarray(4, body.length + 8)));
	return out;
}

function png(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
	const data = view(b);
	const parts: Uint8Array[] = [];
	let orientation: number | null = null;
	let pixels = false;
	let i = 8;
	while (i < b.length) {
		if (i + 12 > b.length) return null;
		const length = data.getUint32(i);
		const name = text(b, i + 4, 4);
		const end = i + 12 + length;
		if (end > b.length || (name === 'IHDR') !== !parts.length) return null;
		if (name === 'IEND') break;
		if (PNG_KEPT.has(name)) parts.push(b.subarray(i, end));
		// Nobody can show a picture with an unknown part that it needs (a capital first letter)
		else if (name.charCodeAt(0) < 0x61) return null;
		else if (name === 'eXIf') orientation ??= orientationOf(withoutExifMark(b.subarray(i + 8, end - 4)));
		pixels ||= name === 'IDAT';
		i = end;
	}
	if (!pixels) return null;
	const [header, ...rest] = parts;
	return joined([PNG, header!, ...(orientation ? [pngChunk('eXIf', orientationOnly(orientation))] : []), ...rest, pngChunk('IEND', new Uint8Array())]);
}

// ---------------------------------------------------------------------------
// GIF
// ---------------------------------------------------------------------------

/** The blocks that programs add: how often it repeats, and its colour profile */
const GIF_KEPT = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012']);

function gif(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
	const colours = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
	/** Where a run of sub-blocks ends. -1: it does not */
	const afterBlocks = (at: number): number => {
		while (at < b.length) {
			if (!b[at]) return at + 1;
			at += b[at]! + 1;
		}
		return -1;
	};
	if (b.length < 13) return null;
	let i = 13 + colours(b[10]!);
	const parts = [b.subarray(0, i)];
	let frames = 0;
	while (i < b.length && b[i] !== 0x3b) {
		let end: number;
		let keep = true;
		if (b[i] === 0x21) {
			const label = b[i + 1];
			end = afterBlocks(i + 2);
			keep = label === 0xf9 || (label === 0xff && b[i + 2] === 11 && GIF_KEPT.has(text(b, i + 3, 11)));
		} else if (b[i] === 0x2c && i + 10 < b.length) {
			end = afterBlocks(i + 11 + colours(b[i + 9]!));
			if (end > 0) frames++;
		} else {
			// Browsers stop at what is no block, and show the frames before it
			break;
		}
		if (end < 0) break;
		if (keep) parts.push(b.subarray(i, end));
		i = end;
	}
	return frames ? joined([...parts, Uint8Array.of(0x3b)]) : null;
}

// ---------------------------------------------------------------------------
// WebP
// ---------------------------------------------------------------------------

const WEBP_KEPT = new Set(['VP8 ', 'VP8L', 'ALPH', 'ICCP', 'ANIM']);
const HAS_EXIF = 0x08;
const HAS_XMP = 0x04;

function webpChunk(name: string, body: Uint8Array): Uint8Array {
	const out = new Uint8Array(8 + body.length + (body.length & 1));
	out.set([...name].map((c) => c.charCodeAt(0)));
	view(out).setUint32(4, body.length, true);
	out.set(body, 8);
	return out;
}

/** The chunks of a WebP, or of one of its frames. Null: one is not whole. */
function webpChunks(b: Uint8Array): { name: string; body: Uint8Array }[] | null {
	const found: { name: string; body: Uint8Array }[] = [];
	const data = view(b);
	for (let i = 0; i + 8 <= b.length; ) {
		const length = data.getUint32(i + 4, true);
		if (i + 8 + length > b.length) return null;
		found.push({ name: text(b, i, 4), body: b.subarray(i + 8, i + 8 + length) });
		i += 8 + length + (length & 1);
	}
	return found;
}

function webp(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
	const chunks = webpChunks(b.subarray(12, Math.min(b.length, 8 + view(b).getUint32(4, true))));
	if (!chunks) return null;
	const exif = chunks.find(({ name }) => name === 'EXIF');
	const orientation = exif ? orientationOf(withoutExifMark(exif.body)) : null;
	const parts: Uint8Array[] = [];
	let pixels = false;
	for (const { name, body } of chunks) {
		if (name === 'VP8X') {
			if (body.length < 10 || parts.length) return null;
			const head = body.slice();
			head[0] = (head[0]! & ~(HAS_EXIF | HAS_XMP)) | (orientation ? HAS_EXIF : 0);
			parts.push(webpChunk(name, head));
		} else if (name === 'ANMF') {
			const inside = body.length >= 16 ? webpChunks(body.subarray(16)) : null;
			if (!inside) return null;
			parts.push(webpChunk(name, joined([body.subarray(0, 16), ...inside.filter((chunk) => WEBP_KEPT.has(chunk.name)).map((chunk) => webpChunk(chunk.name, chunk.body))])));
			pixels = true;
		} else if (WEBP_KEPT.has(name)) {
			parts.push(webpChunk(name, body));
			pixels ||= name === 'VP8 ' || name === 'VP8L';
		}
	}
	if (!pixels) return null;
	if (orientation && text(parts[0]!, 0, 4) === 'VP8X') parts.push(webpChunk('EXIF', orientationOnly(orientation)));
	const out = joined([Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50), ...parts]);
	view(out).setUint32(4, out.length - 8, true);
	return out;
}

// ---------------------------------------------------------------------------

/** What a file is by its first bytes, whatever it is called. */
export function pictureType(b: Uint8Array): PictureType | null {
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
	if (PNG.every((byte, i) => b[i] === byte)) return 'image/png';
	if (/^GIF8[79]a$/.test(text(b, 0, 6))) return 'image/gif';
	return text(b, 0, 4) === 'RIFF' && text(b, 8, 4) === 'WEBP' ? 'image/webp' : null;
}

export function cleanPicture(file: Uint8Array | ArrayBuffer): CleanPicture | null {
	const b = file instanceof Uint8Array ? file : new Uint8Array(file);
	const type = pictureType(b);
	if (!type) return null;
	const bytes = { 'image/jpeg': jpeg, 'image/png': png, 'image/gif': gif, 'image/webp': webp }[type](b);
	if (!bytes) return null;
	return { type, ext: EXT[type], bytes, changed: bytes.length !== b.length || bytes.some((byte, i) => byte !== b[i]) };
}
