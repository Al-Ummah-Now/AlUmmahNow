/**
 * The check of uploaded pictures for women (docs/features/blur-women.md §Uploaded pictures): which one is next, and what
 * becomes of its files when the answer comes. The looking is done by apps/blur-check, which holds no key to any storage.
 *
 * A picture with a woman leaves its public address for good: its clear file goes to the private bucket, and everyone gets
 * the blurred copy. One whose check failed stays where it is and is shown as it is.
 */
import { clearPictureKey, newPictureRev, PICTURE_BLUR_TABLE, PICTURE_EXTS, reportNeedsAction, resolveNeedsAction, shownPictureKey, type ErrorReporterEnv, type ExecutionContextLike, type PictureBlur } from '@al-ummah/shared-types';
import { brandOfEnv } from '@al-ummah/tenancy';
import { blurWomenOn } from '../blur-women';
import { imagesOrigin } from '../brand';
import { logger } from '../logger';
import { isOwnImage, purgeBunnyEdge, type ImageFilesEnv } from './imageFiles';
import { copyUrl, endAddress, everyStep, type PictureEnv } from './picture-blur';
import { tinyPicture, type TinyPictureEnv } from './picture-tiny';
import { deletePictureFile, deleteUnusedCopy, mayGo, PRIVATE_WAITS_MS, publicFile, waitingPictureFiles } from './picture-files';

export type PictureCheckEnv = Omit<ImageFilesEnv, 'SEARCH_DB'> & PictureEnv & TinyPictureEnv & { BUNNY_API_KEY?: unknown };
type Row = Pick<PictureBlur, 'path' | 'clear' | 'clearRev' | 'ext' | 'shownRev' | 'shownExt'>;

/** Nobody else gets the picture for so long; a check that was lost is done again after it */
export const LEASE_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 4;
export const MAX_PICTURE_BYTES = 30 * 1024 * 1024;
const MINUTE_MS = 60 * 1000;
/** Public files still to remove that one run takes on */
const REMOVALS_A_RUN = 20;

const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const FOREVER = 'public, max-age=31536000, immutable';
const ROW = 'path, clear, clear_rev AS clearRev, ext, shown_rev AS shownRev, shown_ext AS shownExt';

/** A row can be a copy of another environment's; the file's path says whose it is (imageFiles.ts). `/pub/` is our own bucket. */
const isOurs = (env: PictureCheckEnv, path: string): boolean => path.startsWith('/pub/thumbs/') || isOwnImage(env, path);

/** How many wait, and since when the first. None while the switch is off: nothing is spent for a feature nobody uses. */
export async function picturesWaiting(env: PictureCheckEnv, now = Date.now()): Promise<{ waiting: number; oldest: number | null }> {
	if (!env.SEARCH_DB || !(await blurWomenOn(env))) return { waiting: 0, oldest: null };
	const row = await env.SEARCH_DB.prepare(`SELECT COUNT(*) AS waiting, MIN(created_at) AS oldest FROM ${PICTURE_BLUR_TABLE} WHERE state = 'waiting' AND next_at <= ?`).bind(now).first<{ waiting: number; oldest: number | null }>();
	return row ?? { waiting: 0, oldest: null };
}

const publicUrl = (env: PictureCheckEnv, path: string): string =>
	path.startsWith('/pub/') ? `https://${env.MEDIA_PUBLIC_HOST}${path}` : `${imagesOrigin(env)}${path.split('/').map(encodeURIComponent).join('/')}`;

/** The clear file, wherever it is. Null: it is nowhere. */
async function clearFile(env: PictureCheckEnv, row: Row): Promise<ArrayBuffer | null> {
	// At its own address it may have been replaced since a try that stopped halfway kept one privately
	const original = row.clear === 'public' ? await publicFile(env, row.path) : null;
	if (original) return original.bytes();
	const kept = await env.MEDIA_PRIVATE?.get(clearPictureKey(row));
	return (await kept?.arrayBuffer()) ?? null;
}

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

/**
 * What the check found. One in the private folder whose check failed is shown by a public copy, as it can't be at its own address. False: the picture was deleted or checked meanwhile, and nothing of this result is left.
 *
 * At every moment the clear file is where the row says, so a step that fails loses nothing: the copy is named in the row
 * (still `waiting`, so nobody gets it) and stored, the private clear file is stored and looked for, the row says what was
 * found, and only then the public file is removed (`removePublicFile`), now or by `finishRemovals`.
 */
export async function savePictureResult(env: PictureCheckEnv, rev: string, found: PictureResult, now = Date.now()): Promise<boolean> {
	const db = env.SEARCH_DB!;
	const row = await db.prepare(`SELECT ${ROW} FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ? AND state = 'waiting'`).bind(rev).first<Row>();
	if (!row || !isOurs(env, row.path)) return false;
	if (found.result === 'women' && !(PICTURE_EXTS as readonly string[]).includes(found.ext)) throw new Error(`No picture type: ${found.ext}`);
	if (!env.MEDIA || !env.MEDIA_PRIVATE || !env.MEDIA_PUBLIC_HOST) throw new Error('The media buckets are not bound');

	const moves = found.result === 'women' && row.clear === 'public';
	// Of an earlier try that stopped halfway, or of a check that failed
	const before = row.shownRev && row.shownExt ? { rev: row.shownRev, ext: row.shownExt } : null;
	const inPrivate = row.clear === 'private';
	const copied = found.result === 'failed' && inPrivate && !!before && !!(await env.MEDIA.head(shownPictureKey(before.rev, before.ext)));
	const clear = moves || (found.result !== 'women' && inPrivate && !copied) ? await clearFile(env, row) : null;
	if (moves && !clear) {
		await dropWaiting(env, row);
		return false;
	}
	// Where no woman was found, the copy is the picture itself
	const copy = found.result === 'women' ? { bytes: found.bytes, ext: found.ext } : clear ? { bytes: clear, ext: row.ext } : null;
	if (found.result === 'none' && inPrivate && !clear) throw new Error('The private clear file is missing');

	let shown: { rev: string; ext: string } | null = null;
	if (copy) {
		shown = { rev: newPictureRev(), ext: copy.ext };
		const name = (to: typeof shown, from: string | null) =>
			db.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET shown_rev = ?2, shown_ext = ?3 WHERE clear_rev = ?1 AND state = 'waiting' AND shown_rev IS ?4`).bind(rev, to?.rev ?? null, to?.ext ?? null, from).run();
		if (!(await name(shown, row.shownRev)).meta.changes) return false;
		if (before) {
			try {
				if (!(await deletePictureFile(env, row, before))) throw new Error('No original of the picture was found: its copy stays');
				// Everyone may have been shown it, and it may be the clear picture
				if (inPrivate) await endCopy(env, before);
			} catch (error) {
				// Named again, so that the next try or a deletion finds it
				await name(before, shown.rev);
				throw error;
			}
		}
		await env.MEDIA.put(shownPictureKey(shown.rev, shown.ext), copy.bytes, { httpMetadata: { contentType: TYPES[shown.ext], cacheControl: FOREVER } });
	}
	if (moves) {
		await env.MEDIA_PRIVATE.put(clearPictureKey(row), clear!, { httpMetadata: { contentType: TYPES[row.ext] ?? 'application/octet-stream' } });
		if ((await env.MEDIA_PRIVATE.head(clearPictureKey(row)))?.size !== clear!.byteLength) {
			// Or the picture was deleted meanwhile, and this copy after its row was read
			if (shown) await deleteUnusedCopy(env, row, shown);
			throw new Error('The private clear file was not stored whole');
		}
	}
	// Without a new copy the earlier one stays named and stored until this result has won: another one may be showing it
	const saved = await db.prepare(
		`UPDATE ${PICTURE_BLUR_TABLE} SET state = ?2, clear = ?3, public_left = MAX(public_left, ?4), shown_rev = ?5, shown_ext = ?6, model = ?7, reason = ?8, attempts = 0, next_at = ?9, updated_at = ?9
			WHERE clear_rev = ?1 AND state = 'waiting' AND shown_rev IS ?10`,
	).bind(
		rev, found.result, moves ? 'private' : row.clear, moves ? 1 : 0, (shown ?? before)?.rev ?? null, (shown ?? before)?.ext ?? null,
		'model' in found ? (found.model ?? null) : null, 'reason' in found ? found.reason.slice(0, 200) : null, now, shown?.rev ?? row.shownRev,
	).run();
	if (!saved.meta.changes) {
		if (shown) await deleteUnusedCopy(env, row, shown);
		// Stays unless the picture was deleted: another result may need it, now or in a moment
		await deletePictureFile(env, row, 'private');
		return false;
	}
	logger.info('[PictureCheck] Picture checked', { rev, result: found.result, ...('reason' in found ? { reason: found.reason } : {}) });
	if (!shown && before && !inPrivate) await dropEarlierCopy(env, row, before, found.result);
	if (moves) await tryRemoval(env, { ...row, attempts: 0 }, now);
	return true;
}

/** Its name goes first, so that nobody takes it up while the file goes. Never throws: what stays has no name, and is swept (sweepPictureFiles). */
async function dropEarlierCopy(env: PictureCheckEnv, row: Row, copy: { rev: string; ext: string }, state: PictureResult['result']): Promise<void> {
	try {
		// It may be the last original: then it keeps its name
		if (!(await mayGo(env, row, copy))) return;
		const unnamed = await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET shown_rev = NULL, shown_ext = NULL WHERE clear_rev = ?1 AND shown_rev = ?2 AND state = ?3`).bind(row.clearRev, copy.rev, state).run();
		if (unnamed.meta.changes) await deleteUnusedCopy(env, row, copy);
	} catch (error) {
		logger.warn('[PictureCheck] An earlier copy is still to remove', { rev: row.clearRev, error: error instanceof Error ? error.message : String(error) });
	}
}

/** A case's own copies of its picture (migration 0198) */
export interface CaseCopies {
	id: string;
	/** The picture's path, and its clear_rev */
	subject: string;
	ofRev: string;
	keptRev: string | null;
	keptExt: string | null;
	dropRev: string | null;
	dropExt: string | null;
	/** What is being carried out, and by whom: nothing is written once either changed */
	version: number;
	claim: string | null;
}

/** A copy that was deleted goes from every cache too. */
async function endCopy(env: PictureCheckEnv, copy: { rev: string; ext: string }): Promise<void> {
	if ((await endAddress(env, copyUrl(env.MEDIA_PUBLIC_HOST!, { shownRev: copy.rev, shownExt: copy.ext }))) !== 'purged') throw new Error("Cloudflare's cache can't be emptied: no token is set");
}

/** A public copy of the clear picture goes, from every cache too. Throws until all of it ended. */
export async function dropCopy(env: PictureCheckEnv, one: Pick<CaseCopies, 'id' | 'subject' | 'ofRev' | 'dropRev' | 'dropExt'>): Promise<void> {
	if (!one.dropRev || !one.dropExt) return;
	// It is the picture itself, so it has the same type
	if (!(await deletePictureFile(env, { path: one.subject, clearRev: one.ofRev, ext: one.dropExt }, { rev: one.dropRev, ext: one.dropExt }))) throw new Error('No original of the picture was found: its public copy stays');
	await endCopy(env, { rev: one.dropRev, ext: one.dropExt });
	await env.SEARCH_DB!.prepare('UPDATE blur_cases SET drop_rev = NULL, drop_ext = NULL WHERE id = ?1 AND drop_rev = ?2').bind(one.id, one.dropRev).run();
}

/**
 * Brings a picture to what a person decided (blur-corrections.ts): `none` shows it to everyone, `women` blurs it: all of it where
 * there is no blurred copy, as nobody said where she stands, and it is grey until that one is made, or when it can't be. Each step can be done again, and a copy is named in the picture's row or in its case before it
 * is stored, so a deletion finds it. False: the picture is gone. Throws when something is still to do.
 */
export async function setPictureState(env: PictureCheckEnv, one: CaseCopies, rev: string, to: 'none' | 'women' | 'failed', now = Date.now()): Promise<boolean> {
	const db = env.SEARCH_DB!;
	if (!env.MEDIA || !env.MEDIA_PRIVATE || !env.MEDIA_PUBLIC_HOST) throw new Error('The media buckets are not bound');
	// A try that stopped halfway, or a copy that was to go
	await dropCopy(env, one);
	const row = await db.prepare(`SELECT ${ROW}, state FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?`).bind(rev).first<Row & Pick<PictureBlur, 'state'>>();
	if (!row || !isOurs(env, row.path)) return false;
	// Its public file is gone: back to unchecked would show nothing of it, so it is shown by a copy, as everything unchecked is
	if (to === 'failed' && row.clear === 'private') to = 'none';
	if (row.state === to) return true;
	if (row.state === 'waiting') throw new Error('The picture is being checked');
	const same = 'clear_rev = ?1 AND state = ?2 AND shown_rev IS ?3';
	// The copy of a picture without a woman is the picture itself, and so is that of a private one whose check failed
	const isClearCopy = row.state === 'none' || (row.state === 'failed' && row.clear === 'private');

	if (to === 'none' && row.clear === 'private' && isClearCopy && row.shownRev) {
		const named = await db.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET state = 'none', model = 'person', reason = NULL, updated_at = ?4 WHERE ${same} AND EXISTS (SELECT 1 FROM blur_cases WHERE id = ?5 AND version = ?6 AND claim = ?7)`).bind(rev, row.state, row.shownRev, now, one.id, one.version, one.claim).run();
		if (!named.meta.changes) throw new Error('The picture changed meanwhile');
		return true;
	}
	if (to === 'none' && row.clear === 'private') {
		const bytes = await clearFile(env, row);
		if (!bytes) throw new Error('The private clear file is missing');
		const copy = { rev: newPictureRev(), ext: row.ext };
		const named = await db.prepare('UPDATE blur_cases SET drop_rev = ?2, drop_ext = ?3 WHERE id = ?1 AND drop_rev IS NULL AND version = ?4 AND claim = ?5').bind(one.id, copy.rev, copy.ext, one.version, one.claim).run();
		if (!named.meta.changes) throw new Error('The case is gone, or somebody else is at it');
		await env.MEDIA.put(shownPictureKey(copy.rev, copy.ext), bytes, { httpMetadata: { contentType: TYPES[copy.ext], cacheControl: FOREVER } });
		const [shown] = await db.batch([
			db.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET state = 'none', shown_rev = ?4, shown_ext = ?5, model = 'person', reason = NULL, updated_at = ?6 WHERE ${same} AND EXISTS (SELECT 1 FROM blur_cases WHERE id = ?7 AND drop_rev = ?4 AND version = ?8 AND claim = ?9)`)
				.bind(rev, row.state, row.shownRev, copy.rev, copy.ext, now, one.id, one.version, one.claim),
			db.prepare(`UPDATE blur_cases SET drop_rev = NULL, drop_ext = NULL, kept_rev = ?3, kept_ext = ?4 WHERE id = ?1 AND drop_rev = ?2 AND EXISTS (SELECT 1 FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?5 AND shown_rev = ?2)`)
				.bind(one.id, copy.rev, row.shownRev, row.shownExt, rev),
		]);
		if (shown!.meta.changes) return true;
		// Deleted or changed meanwhile: nobody else may know of the copy any more. If the case does, its next try begins with that
		await deleteUnusedCopy(env, row, copy);
		throw new Error('The picture changed meanwhile');
	}

	const moves = to === 'women' && row.clear === 'public';
	const nothing = { rev: null, ext: null };
	if (moves) {
		const bytes = await clearFile(env, row);
		if (!bytes) return false;
		await env.MEDIA_PRIVATE.put(clearPictureKey(row), bytes, { httpMetadata: { contentType: TYPES[row.ext] ?? 'application/octet-stream' } });
		if ((await env.MEDIA_PRIVATE.head(clearPictureKey(row)))?.size !== bytes.byteLength) throw new Error('The private clear file was not stored whole');
	}
	// The clear copy goes, and the blurred one comes back
	const clearCopy = isClearCopy ? { rev: row.shownRev, ext: row.shownExt } : nothing;
	const kept = to === 'none' ? { rev: row.shownRev, ext: row.shownExt } : nothing;
	const next = to === 'none' ? nothing : isClearCopy ? { rev: one.keptRev, ext: one.keptExt } : { rev: row.shownRev, ext: row.shownExt };
	const [changed] = await db.batch([
		db.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET state = ?4, clear = CASE WHEN ?5 = 1 THEN 'private' ELSE clear END, public_left = MAX(public_left, ?5), shown_rev = ?6, shown_ext = ?7, model = 'person', reason = NULL, attempts = 0, next_at = ?8, updated_at = ?8 WHERE ${same} AND EXISTS (SELECT 1 FROM blur_cases WHERE id = ?9 AND version = ?10 AND claim = ?11)`)
			.bind(rev, row.state, row.shownRev, to, moves ? 1 : 0, next.rev, next.ext, now, one.id, one.version, one.claim),
		db.prepare('UPDATE blur_cases SET drop_rev = ?2, drop_ext = ?3, kept_rev = ?4, kept_ext = ?5 WHERE id = ?1 AND changes() > 0').bind(one.id, clearCopy.rev, clearCopy.ext, kept.rev, kept.ext),
	]);
	if (!changed!.meta.changes) {
		// Only if the picture was deleted meanwhile: another one may be at the same decision, and need it
		if (moves) await deletePictureFile(env, row, 'private');
		throw new Error('The picture changed meanwhile');
	}
	if (moves) await tryRemoval(env, { ...row, attempts: 0 }, now);
	await dropCopy(env, { ...one, dropRev: clearCopy.rev, dropExt: clearCopy.ext });
	if (to === 'women' && !next.rev) await blurWhole(env, row, now);
	return true;
}

/** Never throws: what fails leaves the picture grey, which the decision allows. Stored before it is named, as its row already shows what it names. */
async function blurWhole(env: PictureCheckEnv, row: Row, now: number): Promise<void> {
	try {
		const clear = await env.MEDIA_PRIVATE!.get(clearPictureKey(row));
		const bytes = clear && (await tinyPicture(env, await clear.arrayBuffer()));
		if (!bytes) return;
		const copy = { rev: newPictureRev(), ext: 'jpg' };
		await env.MEDIA!.put(shownPictureKey(copy.rev, copy.ext), bytes, { httpMetadata: { contentType: TYPES.jpg, cacheControl: FOREVER } });
		const named = await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET shown_rev = ?2, shown_ext = ?3, updated_at = ?4 WHERE clear_rev = ?1 AND state = 'women' AND shown_rev IS NULL`).bind(row.clearRev, copy.rev, copy.ext, now).run();
		if (!named.meta.changes) await deleteUnusedCopy(env, row, copy);
	} catch (error) {
		logger.warn('[PictureCheck] No blurred copy of a picture a person blurred; it stays grey', { rev: row.clearRev, error: error instanceof Error ? error.message : String(error) });
	}
}

/** The public files that are still to remove, also while the switch is off. Returns how many ended and how many wait on. */
export async function finishRemovals(env: PictureCheckEnv, now = Date.now()): Promise<{ removed: number; left: number }> {
	const done = { removed: 0, left: 0 };
	if (!env.SEARCH_DB) return done;
	const { results } = await env.SEARCH_DB.prepare(`SELECT ${ROW}, attempts FROM ${PICTURE_BLUR_TABLE} WHERE public_left = 1 AND next_at <= ? ORDER BY next_at LIMIT ${REMOVALS_A_RUN}`).bind(now).all<Row & { attempts: number }>();
	for (const row of results ?? []) done[(await tryRemoval(env, row, now)) ? 'removed' : 'left']++;
	return done;
}

/** Never throws: what fails stays marked, and is tried again after 2 minutes, then 4, up to a day. */
async function tryRemoval(env: PictureCheckEnv, row: Row & { attempts: number }, now: number): Promise<boolean> {
	try {
		await removePublicFile(env, row);
		await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET public_left = 0, attempts = 0 WHERE clear_rev = ?`).bind(row.clearRev).run();
		return true;
	} catch (error) {
		logger.warn('[PictureCheck] A public file is still to remove', { rev: row.clearRev, tries: row.attempts + 1, error: error instanceof Error ? error.message : String(error) });
		const wait = Math.min(24 * 60, 2 ** Math.min(row.attempts + 1, 11)) * MINUTE_MS;
		await env.SEARCH_DB!.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET attempts = attempts + 1, next_at = ?2 WHERE clear_rev = ?1 AND public_left = 1`).bind(row.clearRev, now + wait).run().catch(() => undefined);
		return false;
	}
}

const TROUBLE_KEY = 'picture-checks-failed';
/** So many failed tries of a removal, over about an hour, are no passing trouble */
const STUCK_AFTER = 5;

/**
 * Once a day: one item on the admin's Errors page while pictures have a failed check (they are shown as they are, and nothing checks
 * them again by itself) or a public file that can't be removed. The first day with none closes it.
 */
export async function reportPictureTrouble(env: PictureCheckEnv, ctx: ExecutionContextLike | undefined): Promise<{ failed: number; stuck: number; undone: number; waiting: number }> {
	const none = { failed: 0, stuck: 0, undone: 0 };
	if (!env.SEARCH_DB) return { ...none, waiting: 0 };
	const { waiting, since, stopped } = await waitingPictureFiles(env);
	const day = (time: number) => new Date(time).toISOString().slice(0, 10);
	const files = [
		...(waiting && since !== null ? [`Private originals that no picture names: ${waiting}, the first found on ${day(since)}. Each is deleted ${PRIVATE_WAITS_MS / (24 * 3600 * 1000)} days after it was found, the first on ${day(since + PRIVATE_WAITS_MS)}. If the database was restored they can be the last originals. Ask the technical team to stop the clean-up if the database was restored.`] : []),
		...(stopped ? ['The clean-up of picture files is stopped. Ask the technical team to start it again once the rows are restored.'] : []),
	];
	const { failed, stuck, undone } = (await env.SEARCH_DB.prepare(
		`SELECT (SELECT COUNT(*) FROM ${PICTURE_BLUR_TABLE} WHERE state = 'failed') AS failed, (SELECT COUNT(*) FROM ${PICTURE_BLUR_TABLE} WHERE public_left = 1 AND attempts >= ?1) AS stuck, (SELECT COUNT(*) FROM blur_cases WHERE apply = 'due' AND tries >= ?1) AS undone`,
	).bind(STUCK_AFTER).first<typeof none>()) ?? none;
	if (!failed && !stuck && !undone && !files.length) resolveNeedsAction(env as ErrorReporterEnv, ctx, TROUBLE_KEY);
	else {
		reportNeedsAction('api-videos', env as ErrorReporterEnv, ctx, {
			key: TROUBLE_KEY,
			source: 'ops',
			title: 'Uploaded pictures could not be checked or moved',
			message: `Checks that failed: ${failed}. These pictures are shown as they are until they are checked again. Public files that could not be removed: ${stuck}. They are tried again at least once a day; the log says why ("A public file is still to remove"). Decisions about a blur that could not be carried out: ${undone}. They are tried again every hour ("A decision is still to carry out").${files.map((text) => ` ${text}`).join('')}`,
			itemType: 'picture_blur',
			itemId: 'failed',
			extra: { failed: String(failed), stuck: String(stuck), undone: String(undone), waiting: String(waiting) },
		});
	}
	return { failed, stuck, undone, waiting };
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
