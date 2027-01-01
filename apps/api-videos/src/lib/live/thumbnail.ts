/**
 * Thumbnails of live streams and premieres (#1891), stored like a video's custom thumbnail
 * (lib/thumbnail/store.ts) in the stream's own folder.
 *
 *   custom  uploaded in Studio; stays through a swap, a cancel and the end
 *   video   a premiere's own public copy of its video's thumbnail. The video is private while it
 *           waits, so its own thumbnail may be a private address no viewer can load. The copy goes
 *           when the premiere is canceled, shows another video, or its video is removed.
 */
import { LIVE_METADATA_TABLE, mediaVideoPrefixes } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { bunnyHosts, type BunnyLibrariesEnv } from '../bunny/libraries';
import { videoThumbnailFolder } from '../admin/purgeCopies';
import { deleteImageFiles, fileUnder, imagePathInRoot, imagePathOfUrl, imageStorageConfigured, listImageFolder, purgeBunnyEdge, type ImageFilesEnv } from '../media/imageFiles';
import { bunnyRef } from '../media/providers';
import { purgeCdn, purgeCdnOrThrow } from '../media/r2-delivery';
import { logger } from '../logger';
import { NonVideoRepository } from '../r2Repo';
import { fetchableUrl, type ThumbnailRepairEnv } from '../thumbnail/repair';
import { absoluteImageUrl, isOwnImageHost, type Size } from '../thumbnail/shape';
import { erasePicture, erasePicturesUnder, privateKeyOf, type PictureEnv } from '../media/picture-blur';
import { r2ThumbnailPrefix, storeCustomThumbnail } from '../thumbnail/store';
import { detectMimeType } from '../thumbnail/validator';

/** Every live card and the live player are 16:9. */
export const STREAM_THUMBNAIL_SIZE: Size = { width: 1920, height: 1080 };
/** Largest video thumbnail copied to a premiere. */
const MAX_COPY_BYTES = 10 * 1024 * 1024;

export const IMAGE_EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export interface StreamThumbnailFields {
	thumbnailUrl?: string;
	thumbnailSizes?: Record<string, string>;
	thumbnailType?: 'custom' | 'video';
}

type Env = Record<string, unknown> & { videos: R2Bucket; MEDIA?: R2Bucket; MEDIA_PRIVATE?: R2Bucket; MEDIA_PUBLIC_HOST?: string; SEARCH_DB?: D1Database };
type VideoLike = { id: string; thumbnailUrl?: string };

/** Puts the fields on a record, or takes off what was there. */
export function setThumbnail(record: object, fields: StreamThumbnailFields): void {
	const target = record as StreamThumbnailFields;
	delete target.thumbnailUrl;
	delete target.thumbnailSizes;
	delete target.thumbnailType;
	Object.assign(target, fields);
}

export async function storeStreamThumbnail(env: object, streamId: string, image: ArrayBuffer, type: 'custom' | 'video'): Promise<StreamThumbnailFields> {
	const mime = detectMimeType(new Uint8Array(image)) ?? 'image/jpeg';
	const { thumbnailUrl, thumbnailSizes } = await storeCustomThumbnail(env as never, streamId, image, { type: mime, extension: IMAGE_EXTENSIONS[mime] ?? 'jpg' });
	return { thumbnailUrl, thumbnailSizes, thumbnailType: type };
}

/** An object of our media host: its bucket and key (the private address carries a token segment). */
function mediaObject(env: Env, url: string): { bucket: R2Bucket | undefined; key: string } | null {
	const parsed = new URL(url);
	if (!env.MEDIA_PUBLIC_HOST || parsed.hostname !== env.MEDIA_PUBLIC_HOST) return null;
	const [access, ...rest] = parsed.pathname.split('/').filter(Boolean);
	if (access === 'pub') return { bucket: env.MEDIA, key: ['pub', ...rest].join('/') };
	return access === 'priv' ? { bucket: env.MEDIA_PRIVATE, key: ['priv', ...rest.slice(1)].join('/') } : null;
}

/** An uploaded picture that is no longer at its address, because its clear file is private */
async function privateObject(env: Env, path: string): Promise<R2ObjectBody | null> {
	const key = await privateKeyOf(env as never, path);
	return key ? ((await env.MEDIA_PRIVATE?.get(key)) ?? null) : null;
}

async function videoThumbnailBytes(env: Env, video: VideoLike, url: string): Promise<ArrayBuffer | null> {
	const stored = mediaObject(env, url);
	if (stored) {
		// The binding reads every video's files, so only this video's own folders are read
		const own = [...mediaVideoPrefixes(video.id), r2ThumbnailPrefix(video.id)];
		if (!own.some((prefix) => stored.key.startsWith(prefix))) return null;
		const object = (await stored.bucket?.get(stored.key)) ?? (await privateObject(env, `/${stored.key}`));
		return (await object?.arrayBuffer()) ?? null;
	}
	// A record can name any address: only our own image hosts are asked
	if (!isOwnImageHost(url, await bunnyHosts(env as BunnyLibrariesEnv), brandOfEnv(env))) return null;
	const response = await fetch(await fetchableUrl(env as unknown as ThumbnailRepairEnv, video.id, url, bunnyRef(video as never)), { redirect: 'manual' });
	if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_COPY_BYTES) {
		await response.body?.cancel();
		throw new Error(`The video's thumbnail answered ${response.status}`);
	}
	return response.arrayBuffer();
}

/** A premiere's public copy of its video's thumbnail. Never fails the premiere: without one it shows none. */
export async function copyVideoThumbnail(env: object, streamId: string, video: VideoLike): Promise<StreamThumbnailFields> {
	const url = absoluteImageUrl(video.thumbnailUrl);
	if (!url) return {};
	try {
		const image = await videoThumbnailBytes(env as Env, video, url);
		if (image && image.byteLength <= MAX_COPY_BYTES && detectMimeType(new Uint8Array(image))) return await storeStreamThumbnail(env, streamId, image, 'video');
	} catch (error) {
		logger.warn('[LiveThumbnail] The video\'s thumbnail was not copied to its premiere', { streamId, videoId: video.id, error: error instanceof Error ? error.message : String(error) });
	}
	return {};
}

/** The stored file a thumbnail is, when it is in the stream's own folder; a record can name any address. */
function storedFile(env: Env, streamId: string, url: string | undefined): { key: string } | { path: string } | null {
	const path = imagePathOfUrl(url, brandOfEnv(env as never));
	if (path) return fileUnder(imagePathInRoot(path), videoThumbnailFolder(streamId)) ? { path } : null;
	if (!url || !env.MEDIA_PUBLIC_HOST) return null;
	const key = url.startsWith(`https://${env.MEDIA_PUBLIC_HOST}/`) ? url.slice(`https://${env.MEDIA_PUBLIC_HOST}/`.length) : '';
	return fileUnder(key, r2ThumbnailPrefix(streamId)) ? { key } : null;
}

/** Deletes one stored thumbnail and its cached copies. Throws when the file stays; `strict`: when a cached copy may stay too. */
async function deleteStored(env: Env, streamId: string, fields: StreamThumbnailFields, strict = false): Promise<void> {
	const file = storedFile(env, streamId, fields.thumbnailUrl);
	if (!file) return;
	if ('key' in file) {
		await erasePicture(env as PictureEnv, `/${file.key}`);
		await env.MEDIA?.delete(file.key);
	} else await deleteImageFiles(env as ImageFilesEnv, [file.path]);
	const files = [...new Set([fields.thumbnailUrl!, ...Object.values(fields.thumbnailSizes ?? {})])];
	const edge = 'path' in file ? await purgeBunnyEdge(env as never, files) : 'purged';
	if (!strict) return void (await purgeCdn(env as never, { files }));
	await purgeCdnOrThrow(env as never, { files });
	if (edge === 'failed') throw new Error('Bunny edge purge failed');
}

/** A thumbnail no record shows any more. What stays behind on a failure is an unused file, deleted with the stream. */
export async function discardThumbnail(env: object, streamId: string, fields: StreamThumbnailFields | null | undefined): Promise<void> {
	if (!fields?.thumbnailUrl) return;
	try {
		await deleteStored(env as Env, streamId, fields);
	} catch (error) {
		logger.warn('[LiveThumbnail] Old thumbnail not deleted', { streamId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Every thumbnail ever stored for the stream (it is being deleted). Throws, so the deletion is tried again. */
export async function removeStreamThumbnails(env: object, streamId: string): Promise<void> {
	const { MEDIA } = env as Env;
	if (MEDIA) {
		const keys = (await MEDIA.list({ prefix: r2ThumbnailPrefix(streamId) })).objects.map((o) => o.key);
		if (keys.length) await MEDIA.delete(keys);
		await erasePicturesUnder(env as PictureEnv, `/${r2ThumbnailPrefix(streamId)}`);
	}
	const images = env as ImageFilesEnv;
	if (imageStorageConfigured(images)) await deleteImageFiles(images, await listImageFolder(images, videoThumbnailFolder(streamId)));
}

/** Takes the copy of its video's thumbnail off a premiere; an uploaded one stays. The file goes first, so a failure is tried again. */
export async function dropCopiedThumbnail(env: object, streamId: string, strict = false): Promise<void> {
	const streams = new NonVideoRepository<StreamThumbnailFields>((env as Env).videos);
	const key = `livestream:${streamId}`;
	const stream = await streams.getObject(key);
	if (stream?.thumbnailType !== 'video') return;
	await deleteStored(env as Env, streamId, stream, strict);
	await streams.updateObject(key, (fresh) => {
		if (fresh.thumbnailUrl !== stream.thumbnailUrl) return false;
		setThumbnail(fresh, {});
		return true;
	});
}

/** The premieres that showed this video lose its thumbnail: the video was removed. */
export async function dropCopiesOfVideo(env: object, videoId: string, strict = false): Promise<void> {
	const db = (env as Env).SEARCH_DB;
	if (!db) return;
	const { results } = await db.prepare(`SELECT stream_id FROM ${LIVE_METADATA_TABLE} WHERE premiere_video_id = ?`).bind(videoId).all<{ stream_id: string }>();
	for (const row of results ?? []) await dropCopiedThumbnail(env, row.stream_id, strict);
}
