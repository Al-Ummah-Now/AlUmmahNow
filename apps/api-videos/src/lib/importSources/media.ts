/**
 * An imported item's images, copied to the platform media host first, as any post image
 * (endpoints/community/upload-images.ts): the same storage path, the same image-owner record for the
 * CSAM index, the file checked by its bytes. The file name comes from the source and item, so a retried
 * job writes the same file again instead of a second copy.
 */
import { IMPORT_MAX_IMAGE_BYTES, type PostImage } from '@al-ummah/shared-types';
import { ownImagePath, putImageFile } from '../media/imageFiles';
import { keptPrivately, markIfPrivate } from '../media/picture-blur';
import { postImageFolder } from '../community/postMedia';
import { readLimited, safeFetch, PreviewError, fetchAs } from '../link-preview';
import { validateImageMagicBytes } from '../security/magic-bytes';
import { imageSize } from '../thumbnail/shape';
import { recordImageOwner } from '../csam/imageOwners';
import { TG_FILE, telegramFileUrl } from './telegram';
import type { FetchedImage } from './fetchers';
import { logger } from '../logger';
import { imagesOrigin } from '../brand';
import { brandOfEnv } from '@al-ummah/tenancy';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A source URL ready to fetch. Only a Telegram source's items name files by their Telegram id (fetched
 * through getFile with our bot): any other source naming one is refused, so a feed or a post can never
 * make us download a file our bot can see. Every other URL must be public https (the fetch checks the
 * address again, lib/link-preview.ts).
 */
export async function resolveSourceUrl(env: unknown, network: string, url: string, f: typeof fetch = fetch): Promise<{ url: string; bytes: number | null } | null> {
	if (url.startsWith(TG_FILE)) return network === 'telegram' ? telegramFileUrl(env as never, url.slice(TG_FILE.length), f) : null;
	if (network === 'telegram') return null;
	if (!/^https:\/\//i.test(url)) return null;
	return { url, bytes: null };
}

export interface CopyImagesInput {
	channelId: string;
	/** The source's network (only Telegram sources name Telegram files) */
	network: string;
	ownerId: string;
	/** Names the files (source id and item id) */
	key: string;
	images: FetchedImage[];
}

/**
 * Copies the images in order, returning null for any slot that is missing, too big or not an image so
 * callers that reference images by index (such as inline article placeholders) keep exact alignment.
 * A storage failure throws, so the job retries.
 */
export async function copyImagesIndexed(env: Record<string, unknown>, input: CopyImagesInput, f: typeof fetch = fetch): Promise<Array<PostImage | null>> {
	const out: Array<PostImage | null> = [];
	for (const [index, image] of input.images.slice(0, 10).entries()) {
		let bytes: Uint8Array;
		try {
			const source = await resolveSourceUrl(env, input.network, image.url, f);
			if (!source) {
				out.push(null);
				continue;
			}
			const res = await safeFetch(source.url, 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9', fetchAs(brandOfEnv(env), f));
			bytes = await readLimited(res, IMPORT_MAX_IMAGE_BYTES, true);
		} catch (error) {
			if (error instanceof PreviewError) {
				logger.debug('[ImportSources] Image left out', { key: input.key, index, code: error.code });
				out.push(null);
				continue;
			}
			throw error;
		}
		const check = validateImageMagicBytes(bytes);
		const type = check.detectedMimeType ?? '';
		if (!check.isValid || !EXT[type]) {
			out.push(null);
			continue;
		}
		const dims = imageSize(bytes);
		const path = ownImagePath(env, `${postImageFolder(input.channelId)}import-${(await sha256Hex(`${input.key}:${index}`)).slice(0, 32)}.${EXT[type]}`);
		// Tried again after the picture was checked: its clear file stays private
		if (!(await keptPrivately(env, path))) {
			if (!(await putImageFile(env, path, new Blob([bytes]).stream() as ReadableStream))) throw new Error('The image could not be stored');
			await markIfPrivate(env, path);
		}
		const url = `${imagesOrigin(env)}${path}`;
		// Who uploaded it: the channel's owner (a CSAM match maps the image to its uploader; lib/csam/imageOwners.ts)
		await recordImageOwner(env as never, url, { kind: 'post_image', ownerId: input.ownerId, channelId: input.channelId });
		out.push({ url, width: dims?.width ?? 0, height: dims?.height ?? 0, mimeType: type, size: bytes.byteLength });
	}
	return out;
}

/**
 * Copies the images; one that is missing, too big or not an image is left out (the caller skips an item
 * that had images and kept none). A storage failure throws, so the job retries.
 */
export async function copyImages(env: Record<string, unknown>, input: CopyImagesInput, f: typeof fetch = fetch): Promise<PostImage[]> {
	return (await copyImagesIndexed(env, input, f)).filter((img): img is PostImage => img !== null);
}
