/**
 * The media of an ad (docs/features/ads.md §Media): a picture, and for a video also the video. The admin's form crops the
 * picture (or a frame of the video) to 16:9 and writes it as a JPEG of exactly AD_IMAGE's size. This takes only that,
 * decodes it and writes it anew (the Images binding), so what is stored is a picture and not a file that only begins like
 * one, and cuts out everything that is not the picture itself (Exif with a place or a camera, colour profiles, comments,
 * whatever follows the end). A video is checked and emptied of such things in mp4.ts. Both are stored on our own image host,
 * so showing an ad never contacts the advertiser. A file's name is its hash: it is never written over with another one.
 */
import { AD_IMAGE, AD_VIDEO } from '@al-ummah/shared-types';
import { ownImagePath, putImageFile, type ImageFilesEnv } from '../media/imageFiles';
import { imageSize } from '../thumbnail/shape';
import { logger } from '../logger';
import { cleanMp4, type Mp4Problem } from './mp4';

export class AdMediaError extends Error {
	/** `media_service_unavailable`: nothing is known to be wrong with the file */
	constructor(readonly code: 'invalid_image' | 'image_size' | Mp4Problem | 'media_service_unavailable') {
		super(code);
	}
	get status(): 400 | 503 {
		return this.code === 'media_service_unavailable' ? 503 : 400;
	}
}

/** For each service a file needs: an admin waits for the answer */
export const AD_MEDIA_TIMEOUT_MS = 15_000;

/** A service's answer in time; else, or when it fails, `media_service_unavailable`. */
async function inTime<T>(what: string, ms: number, work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`No answer in ${ms} ms`)), ms); })]);
	} catch (error) {
		if (error instanceof AdMediaError) throw error;
		logger.error('[Ads] The media of an ad could not be handled', { what, code: (error as { code?: unknown } | null)?.code, error: error instanceof Error ? error.message : String(error) });
		throw new AdMediaError('media_service_unavailable');
	} finally {
		clearTimeout(timer);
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

/** The picture's own fault: not an image, a format that is not supported or not valid (developers.cloudflare.com/images/reference/troubleshooting). */
const PICTURE_ERRORS: ReadonlySet<unknown> = new Set([9412, 9520, 9523]);

/** The picture decoded and written again as a JPEG. */
export async function redrawn(env: { IMAGES?: ImagesBinding }, jpeg: Uint8Array, timeoutMs = AD_MEDIA_TIMEOUT_MS): Promise<Uint8Array> {
	const draw = async () => {
		if (!env.IMAGES) throw new Error('The Images binding is missing');
		try {
			const result = await env.IMAGES.input(new Blob([jpeg as Uint8Array<ArrayBuffer>]).stream()).output({ format: 'image/jpeg', quality: 90 });
			return new Uint8Array(await result.response().arrayBuffer());
		} catch (error) {
			if (PICTURE_ERRORS.has((error as { code?: unknown } | null)?.code)) throw new AdMediaError('invalid_image');
			throw error;
		}
	};
	return inTime('draw', timeoutMs, draw());
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((v) => v.toString(16).padStart(2, '0')).join('');

export type StoreFile = (path: string, data: ReadableStream) => Promise<boolean>;

async function keep(env: ImageFilesEnv, bytes: Uint8Array, type: 'jpg' | 'mp4', store: StoreFile, timeoutMs: number): Promise<string> {
	const key = ownImagePath(env, `/ads/${hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)).slice(0, 32)}.${type}`);
	const put = async () => {
		if (!(await store(key, new Blob([bytes as Uint8Array<ArrayBuffer>]).stream()))) throw new Error('The image storage refused it');
	};
	await inTime('store', timeoutMs, put());
	return key;
}

/** Checks, cleans and stores what an ad shows; both files are checked before either is stored. The answer is what the ad keeps (AD_IMAGE_KEY, AD_VIDEO_KEY). */
export async function storeAdMedia(
	env: ImageFilesEnv & { IMAGES?: ImagesBinding },
	{ image, video }: { image: Blob; video: Blob | null },
	store: StoreFile = (path, data) => putImageFile(env, path, data),
	timeoutMs = AD_MEDIA_TIMEOUT_MS,
): Promise<{ imageKey: string; videoKey: string | null }> {
	if (image.size > AD_IMAGE.maxBytes) throw new AdMediaError('image_size');
	if (video && video.size > AD_VIDEO.maxBytes) throw new AdMediaError('video_size');
	const asked = bareJpeg(new Uint8Array(await image.arrayBuffer()));
	if (!asked) throw new AdMediaError('invalid_image');
	const cardSize = (jpeg: Uint8Array) => {
		const size = imageSize(jpeg);
		return size?.width === AD_IMAGE.width && size.height === AD_IMAGE.height;
	};
	if (!cardSize(asked)) throw new AdMediaError('image_size');
	const mp4 = video && cleanMp4(new Uint8Array(await video.arrayBuffer()));
	if (mp4 && mp4.problem !== null) throw new AdMediaError(mp4.problem);
	const clean = bareJpeg(await redrawn(env, asked, timeoutMs));
	if (!clean || !cardSize(clean)) throw new AdMediaError('invalid_image');
	const [imageKey, videoKey] = await Promise.all([keep(env, clean, 'jpg', store, timeoutMs), mp4 ? keep(env, mp4.bytes, 'mp4', store, timeoutMs) : null]);
	return { imageKey, videoKey };
}
