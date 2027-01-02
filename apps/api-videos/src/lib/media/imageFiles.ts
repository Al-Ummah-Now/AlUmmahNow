/**
 * Files on images.alummahnow.net (the Bunny Storage zone `ZONE`): deleting one, listing and
 * emptying a folder. Used by the purges (a deleted video's custom thumbnails, a deleted post's
 * or channel's post images; issues #699, #700) and by the CSAM takedown (lib/csam/contain.ts).
 *
 * Every call is idempotent: a file or folder that is already gone (404) counts as deleted.
 */
import { getSecret, requireEnvVar } from '../env-helpers';
import { forgetImageOwner } from '../csam/imageOwners';
import { isBrandImageHost, type Brand } from '@al-ummah/tenancy';
import BunnyStorageClient from '../bunny/storage';
import { logger } from '../logger';
import type { CleanPicture } from './clean-picture';
import { erasePicture, picturePathsUnder, type PictureEnv } from './picture-blur';

export type ImageFilesEnv = { image_storage_key?: unknown; ZONE?: string; SEARCH_DB?: unknown; ENVIRONMENT?: string; IMAGE_FOLDER?: string } & Omit<PictureEnv, 'SEARCH_DB'>;

const STORAGE_HOST = 'https://storage.bunnycdn.com';

/** True when the image storage zone is configured (every deployed environment). */
export function imageStorageConfigured(env: ImageFilesEnv): boolean {
	return !!env.ZONE && !!env.image_storage_key;
}

async function storageKey(env: ImageFilesEnv): Promise<string> {
	const key = env.image_storage_key ? await getSecret(env.image_storage_key, 'image_storage_key') : '';
	if (!key || !env.ZONE) throw new Error('Image storage is not configured');
	return key;
}

/**
 * Every environment stores its images in the one zone, each under its own root: production at the top, any
 * other in `/env/<name>/` (`IMAGE_FOLDER`; `dev` when it is not set or not a name). The path says whose a file is, never a
 * record or a row: those can be a copy of another environment's.
 */
const ENV_ROOT = '/env/';

function imageRoot(env: object): string {
	const { ENVIRONMENT, IMAGE_FOLDER } = env as ImageFilesEnv;
	if (!IMAGE_FOLDER && ENVIRONMENT === 'production') return '';
	return `${ENV_ROOT}${/^[a-z0-9-]{1,32}$/.test(IMAGE_FOLDER ?? '') ? IMAGE_FOLDER : 'dev'}`;
}

/** Where this environment stores the file (or folder) it calls `path`. */
export const ownImagePath = (env: object, path: string): string => `${imageRoot(env)}${path}`;

/** What an environment calls a stored file: its path without the environment's root. Says nothing about whose it is. */
export const imagePathInRoot = (path: string): string => path.replace(/^\/env\/[a-z0-9-]{1,32}(?=\/)/, '');

/** Only these may be written, moved or deleted here: this environment's own files. Anything unclear is not. */
export function isOwnImage(env: object, path: string): boolean {
	const segments = path.split('/');
	if (!path.startsWith('/') || path.includes('\\') || segments.some((s) => s === '.' || s === '..')) return false;
	const plain = path.replace(/\/{2,}/g, '/');
	const root = imageRoot(env);
	return root ? plain.startsWith(`${root}/`) : !plain.startsWith(ENV_ROOT);
}

/** Stores one file at a path from `ownImagePath`. False when the storage refused it. `key`: read already, beside other work. */
export async function putImageFile(env: ImageFilesEnv, path: string, data: ReadableStream, key?: string): Promise<boolean> {
	if (!isOwnImage(env, path)) throw new Error('The image path is not this environment\'s');
	const access = key ?? (await storageKey(env));
	return new BunnyStorageClient(requireEnvVar(env as never, 'ZONE'), access).putFile(path, data);
}

/** The same for a picture that somebody uploaded: it is stored as it was written anew (clean-picture.ts), never as it came. */
export async function putPicture(env: ImageFilesEnv, path: string, picture: CleanPicture, key?: string): Promise<boolean> {
	return putImageFile(env, path, new Blob([picture.bytes]).stream(), key);
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

const EXISTS_TIMEOUT_MS = 10_000;

/** Whether the file is stored. Throws when the storage could not say, or not in time. */
export async function imageFileExists(env: ImageFilesEnv, path: string): Promise<boolean> {
	const res = await fetch(`${STORAGE_HOST}/${env.ZONE}${encodePath(path)}`, { headers: { AccessKey: await storageKey(env) }, signal: AbortSignal.timeout(EXISTS_TIMEOUT_MS) });
	await res.body?.cancel().catch(() => undefined);
	if (res.ok) return true;
	if (res.status === 404) return false;
	throw new Error(`Image storage answered ${res.status}`);
}

/** The path of one of our image URLs (`/…`, decoded), or null for any other URL. */
export function imagePathOfUrl(url: unknown, brand: Brand): string | null {
	if (typeof url !== 'string' || !url) return null;
	try {
		const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url.replace(/^\/+/, '')}`);
		return isBrandImageHost(brand, u.hostname) ? decodeURIComponent(u.pathname) || null : null;
	} catch {
		return null;
	}
}

/** A path that is one plain file directly under `prefix` (no dot segments, no sub-folders, no encoded separators). */
export function fileUnder(path: string, prefix: string): boolean {
	if (!path.startsWith(prefix)) return false;
	const rest = path.slice(prefix.length);
	return !!rest && !rest.includes('/') && rest !== '.' && rest !== '..' && !rest.includes('\\');
}

/** Deletes one stored file, and what the blur kept of it. A file that is already gone counts as done; another environment's is left ('not_ours'). */
export async function deleteImageFile(env: ImageFilesEnv, path: string): Promise<'deleted' | 'gone' | 'not_ours'> {
	await erasePicture(env as PictureEnv, path);
	return deleteStoredFile(env, path);
}

/** The stored file alone: the one place that deletes from the image storage. */
export async function deleteStoredFile(env: ImageFilesEnv, path: string): Promise<'deleted' | 'gone' | 'not_ours'> {
	if (!isOwnImage(env, path)) {
		logger.warn('[ImageFiles] Not deleted: the file is not this environment\'s', { path });
		return 'not_ours';
	}
	const key = await storageKey(env);
	const res = await fetch(`${STORAGE_HOST}/${env.ZONE}${encodePath(path)}`, { method: 'DELETE', headers: { AccessKey: key } });
	if (res.status === 404) return 'gone';
	if (!res.ok) throw new Error(`Image storage delete answered ${res.status}`);
	return 'deleted';
}

interface StoredItem { ObjectName?: string; IsDirectory?: boolean; LastChanged?: string; Length?: number }

/** What the storage has directly in this environment's folder `/a/b/`; nothing when the folder does not exist. */
async function listStored(env: ImageFilesEnv, folder: string): Promise<{ dir: string; items: Array<StoredItem & { ObjectName: string }> }> {
	const dir = ownImagePath(env, folder.endsWith('/') ? folder : `${folder}/`);
	const key = await storageKey(env);
	const res = await fetch(`${STORAGE_HOST}/${env.ZONE}${encodePath(dir)}`, { headers: { AccessKey: key, Accept: 'application/json' } });
	if (!res.ok && res.status !== 404) throw new Error(`Image storage list answered ${res.status}`);
	const items = res.ok ? ((await res.json().catch(() => [])) as StoredItem[]) : [];
	return { dir, items: (Array.isArray(items) ? items : []).filter((item): item is StoredItem & { ObjectName: string } => typeof item?.ObjectName === 'string' && !!item.ObjectName) };
}

/** The public files directly in this environment's folder `/a/b/`, with when each was written (null when the storage doesn't say) and its size. */
export async function listStoredFiles(env: ImageFilesEnv, folder: string): Promise<{ path: string; writtenAt: number | null; size?: number }[]> {
	const { dir, items } = await listStored(env, folder);
	return items
		.filter((item) => !item.IsDirectory)
		.map((item) => {
			// Written in UTC, without saying so
			const at = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(item.LastChanged ?? '') ? item.LastChanged! : `${item.LastChanged}Z`);
			return { path: `${dir}${item.ObjectName}`, writtenAt: Number.isNaN(at) ? null : at, ...(typeof item.Length === 'number' ? { size: item.Length } : {}) };
		});
}

/** The names of the folders directly in this environment's folder `/a/b/`. */
export async function listStoredFolders(env: ImageFilesEnv, folder: string): Promise<string[]> {
	return (await listStored(env, folder)).items.filter((item) => item.IsDirectory).map((item) => item.ObjectName);
}

/** The stored paths of the files directly in this environment's folder `/a/b/`, those kept privately too; none when the folder does not exist. */
export async function listImageFolder(env: ImageFilesEnv, folder: string): Promise<string[]> {
	const dir = ownImagePath(env, folder.endsWith('/') ? folder : `${folder}/`);
	const stored = (await listStoredFiles(env, folder)).map((file) => file.path);
	return [...new Set([...stored, ...(await picturePathsUnder(env as PictureEnv, dir))])].filter((path) => fileUnder(path, dir));
}

/**
 * Deletes the given files and their `image_owners` rows (lib/csam/imageOwners.ts). Returns how
 * many were deleted (gone ones are not counted). Throws on the first failure, so a job retries.
 */
export async function deleteImageFiles(env: ImageFilesEnv, paths: Iterable<string>): Promise<number> {
	let deleted = 0;
	for (const path of new Set(paths)) {
		if ((await deleteImageFile(env, path)) === 'deleted') deleted++;
		await forgetImageOwner(env.SEARCH_DB as D1Database | undefined, path);
	}
	return deleted;
}

/** Empties one folder (its files; there are no sub-folders under ours). Returns how many were deleted. */
export async function deleteImageFolder(env: ImageFilesEnv, folder: string): Promise<number> {
	return deleteImageFiles(env, await listImageFolder(env, folder));
}

/** Bunny's own edge (images are pulled through it): purged when an account API key is set. */
export async function purgeBunnyEdge(env: { BUNNY_API_KEY?: unknown }, urls: string[]): Promise<'purged' | 'not_configured' | 'failed'> {
	const key = env.BUNNY_API_KEY ? await getSecret(env.BUNNY_API_KEY as never, 'BUNNY_API_KEY').catch(() => '') : '';
	if (!key) return 'not_configured';
	for (const url of urls) {
		const res = await fetch(`https://api.bunny.net/purge?url=${encodeURIComponent(url)}&async=false`, { method: 'POST', headers: { AccessKey: key } });
		if (!res.ok) return 'failed';
	}
	return 'purged';
}
