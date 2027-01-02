/**
 * The check of uploaded pictures for women (docs/features/blur-women.md §Uploaded pictures): which one is next, and what
 * becomes of its files when the answer comes. The looking is done by apps/blur-check, which holds no key to any storage.
 *
 * A picture with a woman leaves its public address for good: its clear file goes to the private bucket, and everyone gets
 * the blurred copy. One whose check failed stays where it is and is shown as it is.
 */
import { PICTURE_BLUR_TABLE, PICTURE_EXTS, pictureTrouble, reportNeedsAction, resolveNeedsAction, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { blurWomenOn } from '../blur-women';
import { imagesOrigin } from '../brand';
import { logger } from '../logger';
import { isOwnImage, purgeBunnyEdge, type ImageFilesEnv } from './imageFiles';
import { endAddress, everyStep, type PictureEnv } from './picture-blur';
import { tinyPicture, type TinyPictureEnv } from './picture-tiny';
import { deletePictureFile, PRIVATE_WAITS_MS, waitingPictureFiles } from './picture-files';
import { changePicture, clearFile, PICTURE_ROW, waitAfter, type PictureRow } from './picture-state';

export type PictureCheckEnv = Omit<ImageFilesEnv, 'SEARCH_DB'> & PictureEnv & TinyPictureEnv & { BUNNY_API_KEY?: unknown };
type Row = PictureRow;

/** Nobody else gets the picture for so long; a check that was lost is done again after it */
export const LEASE_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 4;
export const MAX_PICTURE_BYTES = 30 * 1024 * 1024;
/** The Images binding takes no more than 20 MB */
const MAX_TINY_BYTES = 20_000_000;
/** So often the small copy of a picture that a person blurred is tried, over about an hour */
export const GREY_TRIES = 5;
/** Public files still to remove that one run takes on */
const REMOVALS_A_RUN = 20;

const ROW = PICTURE_ROW;

/** A row can be a copy of another environment's; the file's path says whose it is (imageFiles.ts). `/pub/` is our own bucket. */
const isOurs = (env: PictureCheckEnv, path: string): boolean => path.startsWith('/pub/thumbs/') || isOwnImage(env, path);

/** How many wait, and since when the first. None while the switch is off: nothing is spent for a feature nobody uses. */
export async function picturesWaiting(env: PictureCheckEnv, now = Date.now()): Promise<{ waiting: number; oldest: number | null }> {
	if (!env.SEARCH_DB || !(await blurWomenOn(env))) return { waiting: 0, oldest: null };
	const row = await env.SEARCH_DB.prepare(`SELECT COUNT(*) AS waiting, MIN(created_at) AS oldest FROM ${PICTURE_BLUR_TABLE} WHERE state = 'waiting' AND next_at <= ?`).bind(now).first<{ waiting: number; oldest: number | null }>();
	return row ?? { waiting: 0, oldest: null };
}

export const publicUrl = (env: PictureCheckEnv, path: string): string =>
	path.startsWith('/pub/') ? `https://${env.MEDIA_PUBLIC_HOST}${path}` : `${imagesOrigin(env)}${path.split('/').map(encodeURIComponent).join('/')}`;

/** The next picture to check, for this caller alone until LEASE_MS are over. Null: none waits. */
export async function nextPicture(env: PictureCheckEnv, now = Date.now()): Promise<{ rev: string; bytes: ArrayBuffer } | null> {
	while ((await picturesWaiting(env, now)).waiting) {
		const row = await env.SEARCH_DB!.prepare(
			`UPDATE ${PICTURE_BLUR_TABLE} SET attempts = attempts + 1, next_at = ?2, updated_at = ?1
				WHERE path = (SELECT path FROM ${PICTURE_BLUR_TABLE} WHERE state = 'waiting' AND next_at <= ?1 ORDER BY next_at, created_at LIMIT 1) AND state = 'waiting' AND next_at <= ?1
				RETURNING ${ROW}, attempts`,
		).bind(now, now + LEASE_MS).first<Row & { attempts: number }>();
		if (!row) return null;
		if (!isOurs(env, row.path)) {
			await dropWaiting(env, row);
			continue;
		}
		if (row.attempts > MAX_ATTEMPTS) {
			await savePictureResult(env, row.clearRev, { result: 'failed', reason: 'tried too often' }, now);
			continue;
		}
		let bytes: ArrayBuffer | null;
		try {
			bytes = await clearFile(env, row);
		} catch (error) {
			// Not a try of this picture: nobody looked at it
			await countNoTry(env, row.clearRev, now + LEASE_MS);
			throw error;
		}
		if (bytes && bytes.byteLength <= MAX_PICTURE_BYTES) return { rev: row.clearRev, bytes };
		// Deleted, and an old record still names it: its row doesn't stay either
		if (!bytes && row.clear === 'public') await dropWaiting(env, row);
		else await savePictureResult(env, row.clearRev, { result: 'failed', reason: bytes ? 'too large' : 'no file' }, now);
	}
	return null;
}

async function dropWaiting(env: PictureCheckEnv, row: Row): Promise<void> {
	await env.SEARCH_DB!.prepare(`DELETE FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ? AND state = 'waiting'`).bind(row.clearRev).run();
}

async function countNoTry(env: PictureCheckEnv, rev: string, nextAt: number): Promise<boolean> {
	const back = await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET attempts = MAX(0, attempts - 1), next_at = ?2 WHERE clear_rev = ?1 AND state = 'waiting'`).bind(rev, nextAt).run();
	return !!back.meta.changes;
}

/** Given out, but never looked at (the container did not start): that was no try of the picture. */
export const releasePicture = (env: PictureCheckEnv, rev: string, now = Date.now()): Promise<boolean> => countNoTry(env, rev, now);

/** Checks those again whose check failed: one, or all. Returns how many wait now. */
export async function recheckFailed(env: PictureCheckEnv, rev?: string, now = Date.now()): Promise<number> {
	const again = await env.SEARCH_DB!.prepare(
		`UPDATE ${PICTURE_BLUR_TABLE} SET state = 'waiting', reason = NULL, attempts = 0, next_at = 0, updated_at = ?1 WHERE state = 'failed' AND (?2 IS NULL OR clear_rev = ?2)`,
	).bind(now, rev ?? null).run();
	return again.meta.changes ?? 0;
}

export type PictureResult = { result: 'none'; model?: string } | { result: 'women'; bytes: ArrayBuffer; ext: string; model?: string } | { result: 'failed'; reason: string };

/** What the check found. False: the picture was deleted or checked meanwhile, and nothing of this result is left. */
export async function savePictureResult(env: PictureCheckEnv, rev: string, found: PictureResult, now = Date.now()): Promise<boolean> {
	const row = await env.SEARCH_DB!.prepare(`SELECT ${ROW} FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ? AND state = 'waiting'`).bind(rev).first<Row>();
	if (!row || !isOurs(env, row.path)) return false;
	if (found.result === 'women' && !(PICTURE_EXTS as readonly string[]).includes(found.ext)) throw new Error(`No picture type: ${found.ext}`);
	const end = await changePicture(env, row, {
		to: found.result, model: 'model' in found ? (found.model ?? null) : null, reason: 'reason' in found ? found.reason : null,
		...(found.result === 'women' ? { blurred: { bytes: found.bytes, ext: found.ext } } : {}),
	}, now);
	if (end === 'no_file') await dropWaiting(env, row);
	if (end !== 'done') return false;
	logger.info('[PictureCheck] Picture checked', { rev, result: found.result, ...('reason' in found ? { reason: found.reason } : {}) });
	if (found.result === 'women' && row.clear === 'public') await tryRemoval(env, { ...row, tries: 0, nextAt: now }, now);
	return true;
}

/** What a decision is carried out for: nothing is written once its version or claim changed */
export interface PictureCase {
	id: string;
	version: number;
	claim: string | null;
}

/**
 * Brings a picture to what a person decided (blur-corrections.ts): `none` shows it to everyone, `women` blurs it: all of it where
 * there is no blurred copy, as nobody said where she stands, and it is grey until that one is made, or when it can't be. Each
 * step can be done again. False: the picture is gone. Throws when something is still to do.
 */
export async function setPictureState(env: PictureCheckEnv, by: PictureCase, rev: string, to: 'none' | 'women' | 'failed', now = Date.now()): Promise<boolean> {
	const read = () => env.SEARCH_DB!.prepare(`SELECT ${ROW}, attempts FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?`).bind(rev).first<Row & { attempts: number }>();
	const row = await read();
	if (!row || !isOurs(env, row.path)) return false;
	// It is shown as one whose check failed, until this one ends
	if (row.state === 'waiting' && to === 'failed') return true;
	if (row.state === 'waiting') throw new Error('The picture is being checked');
	if (row.state !== to) {
		const end = await changePicture(env, row, { to, model: 'person', by }, now);
		if (end === 'no_file') return false;
		if (end === 'changed') throw new Error('The picture changed meanwhile');
		if (to === 'women' && row.clear === 'public') await tryRemoval(env, { ...row, tries: 0, nextAt: now }, now);
	}
	if (to === 'women') await blurWhole(env, await read(), now);
	return true;
}

/** Never throws: what fails leaves the picture grey, which the decision allows, until the next try (blurGreyPictures). */
async function blurWhole(env: PictureCheckEnv, row: (Row & { attempts: number }) | null, now: number): Promise<boolean> {
	if (row?.state !== 'women' || row.shownRev) return false;
	try {
		// Counted before the work, and for this caller alone
		const mine = await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET attempts = attempts + 1, next_at = ?3 WHERE clear_rev = ?1 AND state = 'women' AND shown_rev IS NULL AND attempts = ?2`).bind(row.clearRev, row.attempts, now + waitAfter(row.attempts + 1)).run();
		if (!mine.meta.changes) return false;
		const clear = await clearFile(env, row);
		if (clear && clear.byteLength > MAX_TINY_BYTES) throw new Error('The picture is too large');
		const bytes = clear && (await tinyPicture(env, clear));
		return !!bytes && (await changePicture(env, row, { to: 'women', blurred: { bytes, ext: 'jpg' }, model: 'person' }, now)) === 'done';
	} catch (error) {
		logger.warn('[PictureCheck] No blurred copy of a picture a person blurred; it stays grey', { rev: row.clearRev, tries: row.attempts + 1, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

/** The small copy that could not be made when a person blurred a picture (blur-corrections.ts finishGreyPictures). `may`: not while a takedown is about it. None: one read of an empty index. */
export async function blurGreyPictures(env: PictureCheckEnv, may: (path: string) => Promise<boolean>, now: number): Promise<{ made: number; left: number }> {
	const done = { made: 0, left: 0 };
	if (!env.SEARCH_DB || !(await blurWomenOn(env))) return done;
	const { results } = await env.SEARCH_DB.prepare(
		`SELECT ${ROW}, attempts FROM ${PICTURE_BLUR_TABLE} INDEXED BY idx_picture_blur_grey WHERE state = 'women' AND shown_rev IS NULL AND next_at <= ?1 AND attempts < ${GREY_TRIES} AND model = 'person' ORDER BY next_at LIMIT 5`,
	).bind(now).all<Row & { attempts: number }>();
	for (const row of results ?? []) {
		if (isOurs(env, row.path) && (await may(row.path))) done[(await blurWhole(env, row, now)) ? 'made' : 'left']++;
		// No try, and no place in front of the others
		else await env.SEARCH_DB.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET next_at = ?2 WHERE clear_rev = ?1 AND state = 'women' AND shown_rev IS NULL`).bind(row.clearRev, now + 60 * 60 * 1000).run();
	}
	return done;
}

/** The public files that are still to remove, also while the switch is off. Returns how many ended and how many wait on. */
export async function finishRemovals(env: PictureCheckEnv, now = Date.now()): Promise<{ removed: number; left: number }> {
	const done = { removed: 0, left: 0 };
	if (!env.SEARCH_DB) return done;
	const { results } = await env.SEARCH_DB.prepare(`SELECT ${ROW}, public_tries AS tries, public_next_at AS nextAt FROM ${PICTURE_BLUR_TABLE} WHERE public_left = 1 AND public_next_at <= ? ORDER BY public_next_at LIMIT ${REMOVALS_A_RUN}`).bind(now).all<Removal>();
	for (const row of results ?? []) done[(await tryRemoval(env, row, now)) ? 'removed' : 'left']++;
	return done;
}

type Removal = Row & { tries: number; nextAt: number };
/** Never throws: what fails stays marked, and is tried again after 2 minutes, then 4, up to a day. */
async function tryRemoval(env: PictureCheckEnv, row: Removal, now: number): Promise<boolean> {
	const next = now + waitAfter(row.tries + 1);
	try {
		// Counted before the work. Another one at it, or a file that was stored again since (markIfPrivate), has another time
		const mine = await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET public_tries = public_tries + 1, public_next_at = ?3 WHERE clear_rev = ?1 AND public_left = 1 AND public_next_at = ?2`).bind(row.clearRev, row.nextAt, next).run();
		if (!mine.meta.changes) return false;
		await removePublicFile(env, row);
		await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET public_left = 0, public_tries = 0 WHERE clear_rev = ?1 AND public_next_at = ?2`).bind(row.clearRev, next).run();
		return true;
	} catch (error) {
		logger.warn('[PictureCheck] A public file is still to remove', { rev: row.clearRev, tries: row.tries + 1, error: error instanceof Error ? error.message : String(error) });
		return false;
	}
}

const TROUBLE_KEY = 'picture-checks-failed';
/** So many failed tries of a removal, over about an hour, are no passing trouble */
const STUCK_AFTER = 5;

/**
 * Once a day: one item on the admin's Errors page while pictures have a failed check (they are shown as they are, and nothing checks
 * them again by itself), a public file that can't be removed, or no blurred copy after a person's decision (they are grey). The first day with none closes it.
 */
export async function reportPictureTrouble(env: PictureCheckEnv, ctx: ExecutionContextLike | undefined): Promise<{ failed: number; stuck: number; undone: number; grey: number; waiting: number }> {
	const none = { failed: 0, stuck: 0, undone: 0, grey: 0 };
	if (!env.SEARCH_DB) return { ...none, waiting: 0 };
	const { waiting, since, stopped } = await waitingPictureFiles(env);
	const { failed, stuck, undone, grey } = (await env.SEARCH_DB.prepare(
		`SELECT (SELECT COUNT(*) FROM ${PICTURE_BLUR_TABLE} WHERE state = 'failed') AS failed, (SELECT COUNT(*) FROM ${PICTURE_BLUR_TABLE} WHERE public_left = 1 AND public_tries >= ?1) + (SELECT COUNT(*) FROM picture_copies WHERE state = 'going' AND tries >= ?1) AS stuck, (SELECT COUNT(*) FROM blur_cases WHERE apply = 'due' AND tries >= ?1) AS undone,
			(SELECT COUNT(*) FROM ${PICTURE_BLUR_TABLE} WHERE state = 'women' AND shown_rev IS NULL) AS grey`,
	).bind(STUCK_AFTER).first<typeof none>()) ?? none;
	const said = pictureTrouble({ failed, stuck, undone, grey, waiting, since, deletedAfterMs: PRIVATE_WAITS_MS, stopped });
	if (!said) resolveNeedsAction(env as ErrorReporterEnv, ctx, TROUBLE_KEY);
	else {
		reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
			key: TROUBLE_KEY,
			source: 'ops',
			...said,
			itemType: 'picture_blur',
			itemId: 'failed',
			extra: { failed: String(failed), stuck: String(stuck), undone: String(undone), grey: String(grey), waiting: String(waiting) },
		});
	}
	return { failed, stuck, undone, grey, waiting };
}

/** The file at its public address, in every cache of it, and the share cards made from it. Each step is taken whatever becomes of the others; throws unless all of it ended. */
async function removePublicFile(env: PictureCheckEnv, row: Row): Promise<void> {
	if (!isOurs(env, row.path)) throw new Error('The file is not this environment\'s');
	const url = publicUrl(env, row.path);
	const ownBucket = row.path.startsWith('/pub/');
	await everyStep(
		async () => {
			if (!(await deletePictureFile(env, row, 'public'))) throw new Error('The private clear file is missing; the public one stays');
		},
		async () => {
			if (ownBucket) return;
			// Its sizes too: they are the same address with a query
			const edge = await purgeBunnyEdge(env, [url, `${url}*`]);
			if (edge !== 'purged') throw new Error(edge === 'failed' ? "Bunny's cache was not emptied" : "Bunny's cache can't be emptied: BUNNY_API_KEY is not set");
		},
		async () => {
			if ((await endAddress(env, url)) !== 'purged') throw new Error("Cloudflare's cache can't be emptied: no token is set");
		},
	);
}
