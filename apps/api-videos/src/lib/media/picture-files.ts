/**
 * The one place that deletes a file of an uploaded picture that stays (docs/features/blur-women.md §Uploaded pictures).
 *
 * The rule: a file goes only when another original was just seen, or the picture itself was deleted. The two originals are
 * not alike: the public one may go once the private one is there, but the private one only with its picture. If each could go
 * because of the other, two at work at the same time could take both.
 */
import { clearPictureKey, PICTURE_BLUR_TABLE, shownPictureKey, type PictureBlur } from '@al-ummah/shared-types';
import { getSecret } from '../env-helpers';
import { deleteStoredFile, type ImageFilesEnv } from './imageFiles';
import type { PictureEnv } from './picture-blur';

export type PictureFilesEnv = Omit<ImageFilesEnv, 'SEARCH_DB'> & PictureEnv;
export type PictureIn = Pick<PictureBlur, 'path' | 'clearRev' | 'ext'>;
/** `public`: at its own address. `private`: the clear file. Else a public copy, clear or blurred */
export type PictureFile = 'public' | 'private' | { rev: string; ext: string };

/** The stored file at the picture's own address, from the storage itself: the address may answer from a cache. */
export async function publicFile(env: PictureFilesEnv, path: string): Promise<{ bytes(): Promise<ArrayBuffer>; leave(): Promise<void> } | null> {
	if (path.startsWith('/pub/')) {
		const object = await env.MEDIA?.get(path.slice(1));
		return object ? { bytes: () => object.arrayBuffer(), leave: async () => void (await object.body?.cancel()) } : null;
	}
	const key = env.image_storage_key ? await getSecret(env.image_storage_key as never, 'image_storage_key') : '';
	if (!key || !env.ZONE) throw new Error('Image storage is not configured');
	const res = await fetch(`https://storage.bunnycdn.com/${env.ZONE}${path.split('/').map(encodeURIComponent).join('/')}`, { headers: { AccessKey: key } });
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`Image storage answered ${res.status}`);
	return { bytes: () => res.arrayBuffer(), leave: async () => void (await res.body?.cancel()) };
}

const privateThere = async (env: PictureFilesEnv, picture: PictureIn): Promise<boolean> => !!(await env.MEDIA_PRIVATE?.head(clearPictureKey(picture)));

async function mayGo(env: PictureFilesEnv, picture: PictureIn, file: PictureFile): Promise<boolean> {
	if (file === 'public') return privateThere(env, picture);
	const row = await env.SEARCH_DB!.prepare(`SELECT clear FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?`).bind(picture.clearRev).first<Pick<PictureBlur, 'clear'>>();
	if (!row) return true;
	if (file === 'private') return false;
	if (await privateThere(env, picture)) return true;
	const original = row.clear === 'public' ? await publicFile(env, picture.path) : null;
	await original?.leave();
	return !!original;
}

/**
 * Deletes one file of a picture. False: it stays, as it may be the last original. Throws when that can't be told or the
 * deletion fails. `erasing`: the picture itself is being deleted (picture-blur.ts erasePicture, and nobody else).
 */
export async function deletePictureFile(env: PictureFilesEnv, picture: PictureIn, file: PictureFile, { erasing = false }: { erasing?: boolean } = {}): Promise<boolean> {
	if (!erasing && !(await mayGo(env, picture, file))) return false;
	const inPrivate = file === 'private';
	if (file === 'public' && !picture.path.startsWith('/pub/')) {
		if ((await deleteStoredFile(env as never, picture.path)) === 'not_ours') throw new Error("The file is not this environment's");
		return true;
	}
	const bucket = inPrivate ? env.MEDIA_PRIVATE : env.MEDIA;
	if (!bucket) throw new Error(`The ${inPrivate ? 'private media' : 'media'} bucket is not bound`);
	await bucket.delete(file === 'private' ? clearPictureKey(picture) : file === 'public' ? picture.path.slice(1) : shownPictureKey(file.rev, file.ext));
	return true;
}
