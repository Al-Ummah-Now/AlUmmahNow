/**
 * The check of uploaded pictures for women (docs/features/blur-women.md §Uploaded pictures): which one is next, and what
 * becomes of its files when the answer comes. The looking is done by apps/blur-check, which holds no key to any storage.
 *
 * A picture with a woman leaves its public address for good: its clear file goes to the private bucket, and everyone gets
 * the blurred copy. So does one that can't be read, which stays grey.
 */
import { clearPictureKey, newPictureRev, PICTURE_BLUR_TABLE, PICTURE_EXTS, shownPictureKey, type PictureBlur } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { blurWomenOn } from '../blur-women';
import { imagesOrigin } from '../brand';
import { getSecret } from '../env-helpers';
import { logger } from '../logger';
import { deleteStoredFile, purgeBunnyEdge, type ImageFilesEnv } from './imageFiles';
import type { PictureEnv } from './picture-blur';
import { purgeCdnOrThrow } from './r2-delivery';
import { shareCardKeys } from './share-cards';

export type PictureCheckEnv = Omit<ImageFilesEnv, 'SEARCH_DB'> & PictureEnv & { BUNNY_API_KEY?: unknown };
type Row = Pick<PictureBlur, 'path' | 'clear' | 'clearRev' | 'ext'>;

/** Nobody else gets the picture for so long; a check that was lost is done again after it */
export const LEASE_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 4;
export const MAX_PICTURE_BYTES = 30 * 1024 * 1024;

const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const FOREVER = 'public, max-age=31536000, immutable';
const ROW = 'path, clear, clear_rev AS clearRev, ext';

/** How many wait. None while the switch is off: nothing is spent for a feature nobody uses. */
export async function picturesWaiting(env: PictureCheckEnv, now = Date.now()): Promise<number> {
	if (!env.SEARCH_DB || !(await blurWomenOn(env))) return 0;
	const row = await env.SEARCH_DB.prepare(`SELECT COUNT(*) AS n FROM ${PICTURE_BLUR_TABLE} WHERE state = 'waiting' AND next_at <= ?`).bind(now).first<{ n: number }>();
	return row?.n ?? 0;
}

const publicUrl = (env: PictureCheckEnv, path: string): string =>
	path.startsWith('/pub/') ? `https://${env.MEDIA_PUBLIC_HOST}${path}` : `${imagesOrigin(env)}${path.split('/').map(encodeURIComponent).join('/')}`;

/** The clear file, wherever it is. Null: it is nowhere. */
async function clearFile(env: PictureCheckEnv, row: Row): Promise<ArrayBuffer | null> {
	// Looked for here first whatever the row says: a result whose last step failed has moved it already
	const kept = await env.MEDIA_PRIVATE?.get(clearPictureKey(row));
	if (kept) return kept.arrayBuffer();
	if (row.clear === 'private') return null;
	if (row.path.startsWith('/pub/')) return (await (await env.MEDIA?.get(row.path.slice(1)))?.arrayBuffer()) ?? null;
	const key = env.image_storage_key ? await getSecret(env.image_storage_key as never, 'image_storage_key') : '';
	if (!key || !env.ZONE) throw new Error('Image storage is not configured');
	// From the storage itself: the public address may answer from a cache
	const res = await fetch(`https://storage.bunnycdn.com/${env.ZONE}${row.path.split('/').map(encodeURIComponent).join('/')}`, { headers: { AccessKey: key } });
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`Image storage answered ${res.status}`);
	return res.arrayBuffer();
}

/** The next picture to check, for this caller alone until LEASE_MS are over. Null: none waits. */
export async function nextPicture(env: PictureCheckEnv, now = Date.now()): Promise<{ rev: string; bytes: ArrayBuffer } | null> {
	while (await picturesWaiting(env, now)) {
		const row = await env.SEARCH_DB!.prepare(
			`UPDATE ${PICTURE_BLUR_TABLE} SET attempts = attempts + 1, next_at = ?2, updated_at = ?1
				WHERE path = (SELECT path FROM ${PICTURE_BLUR_TABLE} WHERE state = 'waiting' AND next_at <= ?1 ORDER BY next_at, created_at LIMIT 1) AND state = 'waiting' AND next_at <= ?1
				RETURNING ${ROW}, attempts`,
		).bind(now, now + LEASE_MS).first<Row & { attempts: number }>();
		if (!row) return null;
		if (row.attempts > MAX_ATTEMPTS) {
			await savePictureResult(env, row.clearRev, { result: 'failed', reason: 'tried too often' }, now);
			continue;
		}
		const bytes = await clearFile(env, row);
		if (bytes && bytes.byteLength <= MAX_PICTURE_BYTES) return { rev: row.clearRev, bytes };
		await savePictureResult(env, row.clearRev, { result: 'failed', reason: bytes ? 'too large' : 'no file' }, now);
	}
	return null;
}

export type PictureResult = { result: 'none'; model?: string } | { result: 'women'; bytes: ArrayBuffer; ext: string; model?: string } | { result: 'failed'; reason: string };

/**
 * What the check found. Steps that end in the row, so that a try that stops is done again: the shown copy, the private
 * clear file, the end of the public one, the row. False: the picture was deleted or checked meanwhile, and nothing is left.
 */
export async function savePictureResult(env: PictureCheckEnv, rev: string, found: PictureResult, now = Date.now()): Promise<boolean> {
	const row = await env.SEARCH_DB!.prepare(`SELECT ${ROW} FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ? AND state = 'waiting'`).bind(rev).first<Row>();
	if (!row) return false;
	if (found.result === 'women' && !(PICTURE_EXTS as readonly string[]).includes(found.ext)) throw new Error(`No picture type: ${found.ext}`);
	if (!env.MEDIA || !env.MEDIA_PRIVATE || !env.MEDIA_PUBLIC_HOST) throw new Error('The media buckets are not bound');
	const clear = found.result === 'none' && row.clear === 'public' ? null : await clearFile(env, row);
	// A file we don't hold is never deleted: an older picture may be served from elsewhere. It is not shown either
	const keepsAddress = row.clear === 'public' && !clear;

	// Where no woman is, the copy is the picture itself
	const copy = found.result === 'women' ? { bytes: found.bytes, ext: found.ext } : found.result === 'none' && clear ? { bytes: clear, ext: row.ext } : null;
	const shown = copy && { rev: newPictureRev(), ext: copy.ext };
	if (shown) await env.MEDIA.put(shownPictureKey(shown.rev, shown.ext), copy.bytes, { httpMetadata: { contentType: TYPES[shown.ext], cacheControl: FOREVER } });
	if (!keepsAddress && row.clear === 'public') {
		await env.MEDIA_PRIVATE.put(clearPictureKey(row), clear!, { httpMetadata: { contentType: TYPES[row.ext] ?? 'application/octet-stream' } });
		await endPublicFile(env, row.path);
	}
	const saved = await env.SEARCH_DB!.prepare(
		`UPDATE ${PICTURE_BLUR_TABLE} SET state = ?2, clear = ?3, shown_rev = ?4, shown_ext = ?5, model = ?6, reason = ?7, updated_at = ?8 WHERE clear_rev = ?1 AND state = 'waiting'`,
	).bind(rev, found.result, keepsAddress ? 'public' : 'private', shown?.rev ?? null, shown?.ext ?? null, 'model' in found ? (found.model ?? null) : null, 'reason' in found ? found.reason.slice(0, 200) : null, now).run();
	if (saved.meta.changes) {
		logger.info('[PictureCheck] Picture checked', { rev, result: found.result, ...('reason' in found ? { reason: found.reason } : {}) });
		return true;
	}
	if (shown) await env.MEDIA.delete(shownPictureKey(shown.rev, shown.ext));
	// Another result of the same picture may have kept this file; a deleted picture has no row
	const left = await env.SEARCH_DB!.prepare(`SELECT 1 AS x FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?`).bind(rev).first();
	if (!left) await env.MEDIA_PRIVATE.delete(clearPictureKey(row));
	return false;
}

/** The file at its public address, in every cache of it, and the share cards made from it. */
async function endPublicFile(env: PictureCheckEnv, path: string): Promise<void> {
	const url = publicUrl(env, path);
	if (path.startsWith('/pub/')) await env.MEDIA!.delete(path.slice(1));
	else {
		await deleteStoredFile(env as never, path);
		// Its sizes too: they are the same address with a query
		if ((await purgeBunnyEdge(env, [url, `${url}*`])) === 'failed') throw new Error("Bunny's cache was not emptied");
	}
	const cards = env.videos ? await shareCardKeys(env.videos, [url]) : [];
	if (cards.length) await env.videos!.delete(cards);
	await purgeCdnOrThrow(env as never, { files: [url] });
}
