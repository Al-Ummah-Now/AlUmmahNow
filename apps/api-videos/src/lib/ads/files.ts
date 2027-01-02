/**
 * Files of ads that no ad has any more (docs/features/ads.md §Media): of one that was deleted or given other media, or whose
 * save failed after the files were stored. Once a day they go, a week after they were written.
 */
import { AD_IMAGE_KEY, AD_VIDEO_KEY } from '@al-ummah/shared-types';
import { deleteImageFile, imageStorageConfigured, listStoredFiles, type ImageFilesEnv } from '../media/imageFiles';

const UNUSED_FOR_MS = 7 * 86_400_000;
/** In one night; the next goes on */
const MOST = 200;

export interface AdFileDeps {
	list?: (folder: string) => Promise<{ path: string; writtenAt: number | null }[]>;
	remove?: (path: string) => Promise<unknown>;
}

const named = async (db: D1Database, paths: readonly string[]): Promise<Set<string>> => {
	const { results = [] } = await db.prepare('SELECT image_key AS path FROM ads WHERE image_key IN (SELECT value FROM json_each(?1)) UNION SELECT video_key FROM ads WHERE video_key IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(paths)).all<{ path: string }>();
	return new Set(results.map((r) => r.path));
};

export async function removeUnusedAdFiles(env: ImageFilesEnv & { SEARCH_DB: D1Database }, now: number, deps: AdFileDeps = {}): Promise<number> {
	if (!deps.list && !imageStorageConfigured(env)) return 0;
	const files = await (deps.list ?? ((folder) => listStoredFiles(env, folder)))('/ads');
	const old = files.filter((f) => (AD_IMAGE_KEY.test(f.path) || AD_VIDEO_KEY.test(f.path)) && f.writtenAt !== null && f.writtenAt < now - UNUSED_FOR_MS).map((f) => f.path);
	if (!old.length) return 0;
	const used = await named(env.SEARCH_DB, old);
	let removed = 0;
	for (const path of old.filter((p) => !used.has(p)).slice(0, MOST)) {
		await (deps.remove ?? ((p) => deleteImageFile(env, p)))(path);
		removed++;
	}
	return removed;
}
