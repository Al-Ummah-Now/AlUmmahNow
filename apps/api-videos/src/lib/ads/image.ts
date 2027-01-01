/**
 * The picture of an ad (wiki AUN-ADS §4; docs/features/ads.md). The admin's form crops it to 16:9 and writes it again as a
 * JPEG of exactly AD_IMAGE's size; this takes only that, and cuts out everything that is not the picture itself (Exif
 * with a place or a camera, colour profiles, comments, whatever follows the end). It is stored on our own image host, so
 * showing an ad never contacts the sponsor. The name is the picture's hash: the same picture is one file, and a file
 * is never written over with another picture.
 */
import { AD_IMAGE } from '@al-ummah/shared-types';
import { ownImagePath, putImageFile, type ImageFilesEnv } from '../media/imageFiles';
import { imageSize } from '../thumbnail/shape';
import { imagesOrigin } from '../brand';

export class AdImageError extends Error {
	constructor(readonly code: 'invalid_image' | 'image_size') {
		super(code);
	}
}

const isMetadata = (marker: number) => (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
const isStandalone = (marker: number) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);

/** The same JPEG without its APP and comment segments and without anything after its end. Null when it is not a whole JPEG. */
export function bareJpeg(b: Uint8Array): Uint8Array | null {
	if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
	const keep: Uint8Array[] = [b.subarray(0, 2)];
	let scans = 0;
	let i = 2;
	while (i + 1 < b.length) {
		if (b[i] !== 0xff) return null;
		const marker = b[i + 1]!;
		if (marker === 0xff) {
			i++;
			continue;
		}
		if (marker === 0xd9) {
			if (!scans) return null;
			keep.push(b.subarray(i, i + 2));
			const out = new Uint8Array(keep.reduce((sum, part) => sum + part.length, 0));
			let at = 0;
			for (const part of keep) {
				out.set(part, at);
				at += part.length;
			}
			return out;
		}
		if (marker === 0x00 || marker === 0xd8 || isStandalone(marker)) return null;
		const length = ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0);
		let end = i + 2 + length;
		if (length < 2 || end > b.length) return null;
		if (marker === 0xda) {
			scans++;
			// The picture's data runs to the next marker; a 0xff in it is followed by 0x00 or a restart marker
			while (end + 1 < b.length && !(b[end] === 0xff && b[end + 1] !== 0x00 && !isStandalone(b[end + 1]!))) end++;
		}
		if (!isMetadata(marker)) keep.push(b.subarray(i, end));
		i = end;
	}
	return null;
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((v) => v.toString(16).padStart(2, '0')).join('');

export type StoreFile = (path: string, data: ReadableStream) => Promise<boolean>;

/** Checks, cleans and stores a picture. `key` is what the campaign keeps (AD_IMAGE_KEY). */
export async function storeAdImage(env: ImageFilesEnv & object, file: Blob, store: StoreFile = (path, data) => putImageFile(env, path, data)): Promise<{ key: string; url: string }> {
	if (file.size > AD_IMAGE.maxBytes) throw new AdImageError('image_size');
	const clean = bareJpeg(new Uint8Array(await file.arrayBuffer()));
	if (!clean) throw new AdImageError('invalid_image');
	const size = imageSize(clean);
	if (size?.width !== AD_IMAGE.width || size.height !== AD_IMAGE.height) throw new AdImageError('image_size');
	const key = ownImagePath(env, `/ads/${hex(await crypto.subtle.digest('SHA-256', clean as Uint8Array<ArrayBuffer>)).slice(0, 32)}.jpg`);
	if (!(await store(key, new Blob([clean as Uint8Array<ArrayBuffer>]).stream()))) throw new Error('The image storage refused the picture of an ad');
	return { key, url: `${imagesOrigin(env)}${key}` };
}
