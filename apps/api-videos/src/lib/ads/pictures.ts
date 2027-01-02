/**
 * Pictures that were uploaded for an ad and never used (docs/features/ads.md §Pictures): the form stores one before the
 * campaign is saved. Once a day those of no version of any campaign go, a week after they were written. A picture that
 * any version names stays for ever: what was shown can always be looked up.
 */
import { AD_IMAGE_KEY } from '@al-ummah/shared-types';
import { deleteImageFile, imageStorageConfigured, listStoredFiles, type ImageFilesEnv } from '../media/imageFiles';

const UNUSED_FOR_MS = 7 * 86_400_000;
/** In one night; the next goes on */
const MOST = 200;

export interface AdPictureDeps {
	list?: (folder: string) => Promise<{ path: string; writtenAt: number | null }[]>;
	remove?: (path: string) => Promise<unknown>;
}

const named = async (db: D1Database, paths: readonly string[]): Promise<Set<string>> => {
	const { results = [] } = await db.prepare('SELECT DISTINCT image_key AS path FROM ad_campaign_revisions WHERE image_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(paths)).all<{ path: string }>();
	return new Set(results.map((r) => r.path));
};

export async function removeUnusedAdPictures(env: ImageFilesEnv & { SEARCH_DB: D1Database }, now: number, deps: AdPictureDeps = {}): Promise<number> {
	if (!deps.list && !imageStorageConfigured(env)) return 0;
	const files = await (deps.list ?? ((folder) => listStoredFiles(env, folder)))('/ads');
	const old = files.filter((f) => AD_IMAGE_KEY.test(f.path) && f.writtenAt !== null && f.writtenAt < now - UNUSED_FOR_MS).map((f) => f.path);
	if (!old.length) return 0;
	const used = await named(env.SEARCH_DB, old);
	let removed = 0;
	for (const path of old.filter((p) => !used.has(p)).slice(0, MOST)) {
		await (deps.remove ?? ((p) => deleteImageFile(env, p)))(path);
		removed++;
	}
	return removed;
}
