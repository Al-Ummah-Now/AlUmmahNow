/**
 * Channel design images (wiki AUN-CHANNEL-DESIGN, v2): a channel's own small image library for its page
 * background and its Home tab's image blocks. No new bucket or table:
 *
 * - the list: R2 channel_sections `design/{channelId}/images.json` (channelDesignKeys.images), written
 *   with an etag check so two uploads at once both land;
 * - the files: the image CDN (Bunny Storage) at /channel-design/{channelId}/{imageId}.{ext}, uploaded
 *   exactly like a channel banner (channelCoverUpdate.ts);
 * - moderation (VR16): the same image check as a banner (imageGate, queueImageScan, subject
 *   'channel_design'). While the check holds, an image is 'pending' and only the channel's designers
 *   see it; a published design shows it once it is approved (applyDesignImageResult, called by
 *   endpoints/review/reviewInternal.ts). A CSAM match takes it down at once (rejectDesignImageByPath).
 */
import {
	CHANNEL_DESIGN_IMAGE_ALT_MAX, CHANNEL_DESIGN_IMAGE_MAX_BYTES, CHANNEL_DESIGN_IMAGE_TYPES, CHANNEL_DESIGN_MAX_IMAGES, channelDesignKeys, channelDesignMediaEntry,
	collectChannelDesignImageIds, type Channel, type ChannelDesignImage, type PublishedChannelDesign,
} from '@al-ummah/shared-types';
import BunnyStorageClient from '../bunny/storage';
import { recordImageOwner } from '../csam/imageOwners';
import { requireEnvVar, requireSecret } from '../env-helpers';
import { imageGate, queueImageScan, type ImageGate, type ImageReviewEnv } from '../review/images';
import { logger } from '../logger';
import { readFileHeader, validateImageMagicBytes } from '../security/magic-bytes';
import { imagesOrigin } from '../brand';

/** The image CDN path prefix of design images (what a CSAM match resolves to). */
export const DESIGN_IMAGE_PATH_PREFIX = '/channel-design/';

/** The result of applying a check's result (same shape as review/images.ts ImageApply). */
export type DesignImageApply = { applied: true; unchanged?: true } | { applied: false; status: 400 | 404 | 409; why: string };

export interface DesignImagesEnv extends ImageReviewEnv {
	channel_sections: R2Bucket;
	channels?: R2Bucket;
	SEARCH_DB?: D1Database;
	image_storage_key?: unknown;
	ZONE?: string;
}

/** Where the files go: Bunny Storage in production, a stand-in in tests. */
export interface DesignImageStorage {
	put(path: string, data: ReadableStream): Promise<boolean>;
	remove(path: string): Promise<void>;
}

async function bunnyStorage(env: DesignImagesEnv): Promise<DesignImageStorage> {
	const key = await requireSecret(env.image_storage_key as never, 'image_storage_key');
	const client = new BunnyStorageClient(requireEnvVar(env as never, 'ZONE'), key);
	return { put: (path, data) => client.putFile(path, data), remove: (path) => client.deleteFile(path) };
}

/** A 400 from the image library (wrong type, too large, too many). */
export class DesignImageError extends Error {
	readonly status: 400 | 404;
	readonly code: string;
	readonly detail: string | null;
	constructor(status: 400 | 404, code: string, detail: string | null = null) {
		super(code);
		this.name = 'DesignImageError';
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const designImagePath = (channelId: string, imageId: string, contentType: string) => `/channel-design/${channelId}/${imageId}.${EXT[contentType] ?? 'img'}`;

/** A random id that is a valid CHANNEL_DESIGN_IMAGE_ID (and a RecordId). */
const newImageId = () => `img_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;

const isImage = (v: unknown): v is ChannelDesignImage => {
	const i = v as ChannelDesignImage | null;
	return !!i && typeof i.id === 'string' && typeof i.url === 'string' && ['approved', 'pending', 'rejected'].includes(i.status);
};

async function readImages(env: Pick<DesignImagesEnv, 'channel_sections'>, channelId: string): Promise<{ images: ChannelDesignImage[]; etag: string | null }> {
	const object = await env.channel_sections.get(channelDesignKeys.images(channelId));
	if (!object) return { images: [], etag: null };
	const body = await object.json<unknown>().catch(() => null);
	return { images: Array.isArray(body) ? body.filter(isImage) : [], etag: object.etag };
}

/** The channel's library, oldest first ([] when it has none). */
export async function listDesignImages(env: Pick<DesignImagesEnv, 'channel_sections'>, channelId: string): Promise<ChannelDesignImage[]> {
	return (await readImages(env, channelId)).images;
}

/**
 * Changes the list with an etag check, retried on a concurrent write. `change` returns the new list, or
 * null to leave it as it is. Returns what was written (or the list as it was).
 */
async function updateImages(
	env: Pick<DesignImagesEnv, 'channel_sections'>,
	channelId: string,
	change: (images: ChannelDesignImage[]) => ChannelDesignImage[] | null,
): Promise<ChannelDesignImage[]> {
	for (let attempt = 1; attempt <= 6; attempt++) {
		const { images, etag } = await readImages(env, channelId);
		const next = change(images.map((i) => ({ ...i })));
		if (!next) return images;
		const written = await env.channel_sections.put(channelDesignKeys.images(channelId), JSON.stringify(next), {
			httpMetadata: { contentType: 'application/json' },
			onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' },
		});
		if (written) return next;
		await new Promise((r) => setTimeout(r, 20 * attempt));
	}
	throw new Error('The channel’s images kept changing; try again');
}

const positive = (v: number | undefined | null): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 20_000 ? v : null);

export interface UploadDesignImageOptions {
	alt?: string;
	width?: number;
	height?: number;
	/** Tests: the file store and the review gate */
	storage?: DesignImageStorage;
	gate?: ImageGate;
}

/**
 * Adds an image to the channel's library: checks it (type, size, the 24-image limit), stores the file
 * on the image CDN, records who uploaded it, appends it to the list and queues its check.
 */
export async function uploadDesignImage(
	env: DesignImagesEnv,
	channel: Pick<Channel, 'id' | 'userId'>,
	userId: string,
	file: File,
	opts: UploadDesignImageOptions = {},
): Promise<ChannelDesignImage> {
	if (!(CHANNEL_DESIGN_IMAGE_TYPES as readonly string[]).includes(file.type)) throw new DesignImageError(400, 'invalid_channel_design_image', 'type');
	if (file.size <= 0 || file.size > CHANNEL_DESIGN_IMAGE_MAX_BYTES) throw new DesignImageError(400, 'invalid_channel_design_image', 'size');
	// The file's own bytes decide its type (never the type the browser names): anything else is refused
	const header = await readFileHeader(file, 16);
	const sniffed = validateImageMagicBytes(header);
	// RIFF alone is any RIFF file (audio too): a WebP names itself at byte 8
	const webp = header.length >= 12 && String.fromCharCode(...header.slice(8, 12)) === 'WEBP';
	const contentType = sniffed.isValid && (sniffed.detectedMimeType !== 'image/webp' || webp) ? sniffed.detectedMimeType : undefined;
	if (!contentType || !(CHANNEL_DESIGN_IMAGE_TYPES as readonly string[]).includes(contentType)) throw new DesignImageError(400, 'invalid_channel_design_image', 'type');
	if ((await listDesignImages(env, channel.id)).length >= CHANNEL_DESIGN_MAX_IMAGES) throw new DesignImageError(400, 'channel_design_image_limit');

	const [storage, gate] = await Promise.all([opts.storage ?? bunnyStorage(env), opts.gate ?? imageGate(env)]);
	const id = newImageId();
	const path = designImagePath(channel.id, id, contentType);
	const url = `${imagesOrigin(env)}${path}`;
	if (!(await storage.put(path, file.stream()))) throw new Error(`Image storage rejected the upload for ${path}`);

	const reviewId = gate.scans ? crypto.randomUUID() : null;
	const image: ChannelDesignImage = {
		id, url,
		alt: (opts.alt ?? '').trim().slice(0, CHANNEL_DESIGN_IMAGE_ALT_MAX),
		contentType,
		bytes: file.size,
		width: positive(opts.width),
		height: positive(opts.height),
		// Pre-publication review (VR16): held images wait for the check; otherwise they show at once
		status: gate.holds ? 'pending' : 'approved',
		createdAt: new Date().toISOString(),
		reviewId,
	};
	let full = false;
	await Promise.all([
		updateImages(env, channel.id, (images) => {
			// Checked again under the etag: two uploads at once can't pass the limit together
			if (images.length >= CHANNEL_DESIGN_MAX_IMAGES) {
				full = true;
				return null;
			}
			return [...images, image];
		}),
		// Who uploaded it (a CSAM match maps the image to its uploader; lib/csam/imageOwners.ts). The
		// table's kinds are fixed: a design image is a channel image like the banner
		recordImageOwner(env, url, { kind: 'channel_cover', ownerId: userId, channelId: channel.id }),
	]);
	if (full) {
		await storage.remove(path).catch(() => undefined);
		throw new DesignImageError(400, 'channel_design_image_limit');
	}
	if (reviewId) {
		// Never throws: an image whose check can't be queued stays pending (fail safe)
		await queueImageScan(env, gate, { subject: 'channel_design', subjectId: channel.id, reviewId, ownerId: channel.userId, channelId: channel.id, images: [url] });
	}
	logger.info('[ChannelDesign] Image added', { channelId: channel.id, imageId: id, status: image.status });
	return image;
}

/**
 * Removes an image from the library (404 when it isn't there), drops it from the live design's media
 * at once, and, best effort, deletes its file.
 */
export async function deleteDesignImage(env: DesignImagesEnv, channelId: string, imageId: string, opts: { storage?: DesignImageStorage } = {}): Promise<ChannelDesignImage> {
	let removed: ChannelDesignImage | null = null;
	await updateImages(env, channelId, (images) => {
		removed = images.find((i) => i.id === imageId) ?? null;
		return removed ? images.filter((i) => i.id !== imageId) : null;
	});
	if (!removed) throw new DesignImageError(404, 'channel_design_image_not_found');
	const image = removed as ChannelDesignImage;
	await syncPublishedMedia(env, channelId, { ...image, status: 'rejected' });
	try {
		const storage = opts.storage ?? (await bunnyStorage(env));
		await storage.remove(new URL(image.url).pathname);
	} catch (error) {
		logger.warn('[ChannelDesign] Image file not deleted', { channelId, imageId, error: error instanceof Error ? error.message : String(error) });
	}
	return image;
}

/**
 * The image check's result for a design image (review/images.ts applyImageResult): approve shows it
 * (and adds it to the published design if that names it), hold keeps it pending, reject hides it
 * everywhere (and removes it from the published design).
 */
export async function applyDesignImageResult(env: DesignImagesEnv, channelId: string, reviewId: string, result: 'approve' | 'hold' | 'reject', byPerson = false): Promise<DesignImageApply> {
	if (!env.channel_sections) return { applied: false, status: 404, why: 'store not bound' };
	let found: ChannelDesignImage | null = null;
	let decided = false;
	const status: ChannelDesignImage['status'] | null = result === 'approve' ? 'approved' : result === 'reject' ? 'rejected' : null;
	await updateImages(env, channelId, (images) => {
		const image = images.find((i) => i.reviewId && i.reviewId === reviewId);
		if (!image) return null;
		// The check's own result is only for an image that waits for it
		decided = !byPerson && image.status !== 'pending';
		found = { ...image, ...(status && !decided ? { status } : {}) };
		if (decided) return null;
		if (!status || image.status === status) return null;
		image.status = status;
		return images;
	});
	// The image was deleted meanwhile: nothing left to show or hide, so the review can be closed
	if (!found) {
		logger.info('[ChannelDesign] Check result for an image no longer in the library', { channelId, reviewId, result });
		return { applied: true, unchanged: true };
	}
	// Approved or rejected already, perhaps by a try that stopped before the published design had it
	if (decided) {
		await syncPublishedMedia(env, channelId, found);
		return { applied: true, unchanged: true };
	}
	if (status) await syncPublishedMedia(env, channelId, found);
	return { applied: true };
}

/**
 * CSAM containment (lib/csam/contain.ts): the design image at `path` is marked rejected at once and
 * dropped from the live design. Returns whether a library image matched.
 */
export async function rejectDesignImageByPath(env: DesignImagesEnv, channelId: string, path: string): Promise<boolean> {
	let found: ChannelDesignImage | null = null;
	await updateImages(env, channelId, (images) => {
		const image = images.find((i) => {
			try {
				return new URL(i.url).pathname === path;
			} catch {
				return false;
			}
		});
		if (!image) return null;
		found = { ...image, status: 'rejected' };
		if (image.status === 'rejected') return null;
		image.status = 'rejected';
		return images;
	});
	if (!found) return false;
	await syncPublishedMedia(env, channelId, found);
	return true;
}

/** Keeps the published design's media snapshot in step with an image's check (or its deletion). */
async function syncPublishedMedia(env: DesignImagesEnv, channelId: string, image: ChannelDesignImage): Promise<void> {
	if (!env.channels) return;
	for (let attempt = 1; attempt <= 5; attempt++) {
		const object = await env.channels.get(channelId);
		if (!object) return;
		const channel = await object.json<Channel & { design?: PublishedChannelDesign | null }>();
		const design = channel.design;
		if (!design || !collectChannelDesignImageIds(design).includes(image.id)) return;
		const media = { ...(design.media ?? {}) };
		if (image.status === 'approved') {
			if (media[image.id]) return;
			media[image.id] = channelDesignMediaEntry(image);
		} else {
			if (!media[image.id]) return;
			delete media[image.id];
		}
		const next = { ...channel, design: { ...design, media }, dateModified: new Date().toISOString() };
		const written = await env.channels.put(channelId, JSON.stringify(next), { httpMetadata: { contentType: 'application/json' }, onlyIf: { etagMatches: object.etag } });
		if (written) return;
		await new Promise((r) => setTimeout(r, 50 * attempt));
	}
	throw new Error('The channel kept changing; the image result will be applied on retry');
}
