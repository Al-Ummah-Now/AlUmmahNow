/**
 * The one place that changes what an uploaded picture is and which files it has (docs/features/blur-women.md §Uploaded
 * pictures), for the check (picture-check.ts) and for a person's decision (blur-corrections.ts) alike.
 *
 * Its row (`picture_blur`) says what it is, where its clear file lies and which copy is shown. Each public copy has a row of its
 * own (`picture_copies`), written before the file is stored and deleted after the file is, and every cache of it. In between
 * one batch changes both tables. So the picture never names a copy that is not stored, no copy is forgotten, and it is always
 * known whether one is the clear picture. What stops halfway is ended by the cron (finishCopies).
 */
import { clearPictureKey, newPictureRev, PICTURE_BLUR_TABLE, shownPictureKey, type PictureBlur } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { copyUrl, endAddress, type PictureEnv } from './picture-blur';
import { deletePictureFile, publicFile, type PictureFilesEnv } from './picture-files';

export type PictureStateEnv = PictureFilesEnv & PictureEnv;
export type PictureRow = Pick<PictureBlur, 'path' | 'state' | 'clear' | 'clearRev' | 'ext' | 'shownRev' | 'shownExt'>;
export const PICTURE_ROW = 'path, state, clear, clear_rev AS clearRev, ext, shown_rev AS shownRev, shown_ext AS shownExt';
type Kind = 'clear' | 'blurred';
interface Copy {
	rev: string;
	ext: string;
}

const MINUTE_MS = 60 * 1000;
/** A copy that was not taken up after so long was given up */
const GIVEN_UP_MS = 15 * MINUTE_MS;
const COPIES_A_RUN = 20;
const TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const FOREVER = 'public, max-age=31536000, immutable';
/** After 2 minutes, then 4, up to a day */
export const waitAfter = (tries: number): number => Math.min(24 * 60, 2 ** Math.min(tries, 11)) * MINUTE_MS;

/** The clear file, wherever it is. Null: it is nowhere. */
export async function clearFile(env: PictureStateEnv, row: PictureRow): Promise<ArrayBuffer | null> {
	// At its own address it may have been replaced since a try that stopped halfway kept one privately
	const original = row.clear === 'public' ? await publicFile(env, row.path) : null;
	if (original) return original.bytes();
	const kept = await env.MEDIA_PRIVATE?.get(clearPictureKey(row));
	return (await kept?.arrayBuffer()) ?? null;
}

/** Null: the picture is gone. */
async function storeCopy(env: PictureStateEnv, row: PictureRow, kind: Kind, ext: string, bytes: ArrayBuffer, now: number): Promise<Copy | null> {
	const copy = { rev: newPictureRev(), ext };
	const named = await env.SEARCH_DB!.prepare(
		`INSERT INTO picture_copies (rev, clear_rev, ext, kind, state, next_at, created_at) SELECT ?1, ?2, ?3, ?4, 'new', ?5, ?6 WHERE EXISTS (SELECT 1 FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?2)`,
	).bind(copy.rev, row.clearRev, ext, kind, now + GIVEN_UP_MS, now).run();
	if (!named.meta.changes) return null;
	await env.MEDIA!.put(shownPictureKey(copy.rev, ext), bytes, { httpMetadata: { contentType: TYPES[ext], cacheControl: FOREVER } });
	return copy;
}

/** The one there is, if its file is: after a rollback the code before this table may have deleted it. */
async function usedCopy(env: PictureStateEnv, row: PictureRow, kind: Kind): Promise<Copy | null> {
	const copy = await env.SEARCH_DB!.prepare("SELECT rev, ext FROM picture_copies WHERE clear_rev = ?1 AND kind = ?2 AND state = 'used' ORDER BY created_at DESC LIMIT 1").bind(row.clearRev, kind).first<Copy>();
	return copy && (await env.MEDIA!.head(shownPictureKey(copy.rev, copy.ext))) ? copy : null;
}

export interface PictureChange {
	to: 'none' | 'women' | 'failed';
	/** Of a check, or the small one of a person's blur. Without it the one that is kept is shown, or grey */
	blurred?: { bytes: ArrayBuffer; ext: string };
	model: string | null;
	reason?: string | null;
	/** Only while this case is being carried out by this claim */
	by?: { id: string; version: number; claim: string | null };
}

/**
 * Brings the picture from what `row` says to `to`. With a woman its clear file lies in the private bucket for good, and its
 * blurred copy is shown, or grey. Else the picture itself is: at its own address, or by a clear copy where that file is gone.
 *
 * `changed`: somebody else was first, or the picture was deleted, and nothing of this try is left. `no_file`: there is no
 * picture at its address. Throws when a step fails: then the row says what it said, and all that it names is there.
 */
export async function changePicture(env: PictureStateEnv, row: PictureRow, { to, blurred, model, reason = null, by }: PictureChange, now = Date.now()): Promise<'done' | 'changed' | 'no_file'> {
	const db = env.SEARCH_DB!;
	if (!env.MEDIA || !env.MEDIA_PRIVATE || !env.MEDIA_PUBLIC_HOST) throw new Error('The media buckets are not bound');
	const moves = to === 'women' && row.clear === 'public';
	if (moves) {
		const clear = await clearFile(env, row);
		if (!clear) return 'no_file';
		await env.MEDIA_PRIVATE.put(clearPictureKey(row), clear, { httpMetadata: { contentType: TYPES[row.ext] ?? 'application/octet-stream' } });
		if ((await env.MEDIA_PRIVATE.head(clearPictureKey(row)))?.size !== clear.byteLength) throw new Error('The private clear file was not stored whole');
	}
	let copy: Copy | null = null;
	let made: Copy | null = null;
	if (to === 'women') copy = blurred ? (made = await storeCopy(env, row, 'blurred', blurred.ext, blurred.bytes, now)) : await usedCopy(env, row, 'blurred');
	else if (row.clear === 'private') {
		copy = await usedCopy(env, row, 'clear');
		if (!copy) {
			const clear = await clearFile(env, row);
			if (!clear && to === 'none') throw new Error('The private clear file is missing');
			if (clear) copy = made = await storeCopy(env, row, 'clear', row.ext, clear, now);
		}
	}
	const [changed] = await db.batch([
		db.prepare(
			`UPDATE ${PICTURE_BLUR_TABLE} SET state = ?4, clear = CASE WHEN ?5 = 1 THEN 'private' ELSE clear END, public_left = MAX(public_left, ?5), shown_rev = ?6, shown_ext = ?7, model = ?8, reason = ?9, attempts = 0, next_at = ?10, updated_at = ?10,
					public_tries = CASE WHEN ?5 = 1 THEN 0 ELSE public_tries END, public_next_at = CASE WHEN ?5 = 1 THEN ?10 ELSE public_next_at END
				WHERE clear_rev = ?1 AND state = ?2 AND shown_rev IS ?3 AND (?6 IS NULL OR EXISTS (SELECT 1 FROM picture_copies WHERE rev = ?6 AND state <> 'going'))
					AND (?11 IS NULL OR EXISTS (SELECT 1 FROM blur_cases WHERE id = ?11 AND version = ?12 AND claim = ?13))`,
		).bind(row.clearRev, row.state, row.shownRev, to, moves ? 1 : 0, copy?.rev ?? null, copy?.ext ?? null, model, reason?.slice(0, 200) ?? null, now, by?.id ?? null, by?.version ?? null, by?.claim ?? null),
		// Only if that was done. The newest blurred one is kept for the way back
		db.prepare(
			`UPDATE picture_copies SET next_at = 0, state = CASE WHEN rev = ?2 OR (?3 <> 'women' AND kind = 'blurred') THEN 'used' ELSE 'going' END
				WHERE clear_rev = ?1 AND (state = 'used' OR rev = ?2) AND changes() > 0`,
		).bind(row.clearRev, copy?.rev ?? null, to),
		// The replaced one has no row when the code before this table made it: it goes all the same, or is kept for the way back
		...(row.shownRev && row.shownRev !== copy?.rev
			? [db.prepare(
				`INSERT OR IGNORE INTO picture_copies (rev, clear_rev, ext, kind, state, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?2 AND shown_rev IS NOT ?1)`,
			).bind(row.shownRev, row.clearRev, row.shownExt, row.state === 'women' ? 'blurred' : 'clear', row.state === 'women' && to !== 'women' ? 'used' : 'going', now)]
			: []),
		// An answer of the check: what was to leave the picture as one whose check failed, or to make it that again, leaves it as it is now
		...(row.state === 'waiting' && to !== 'failed'
			? [db.prepare(
				`UPDATE blur_cases SET undo_json = CASE json_extract(undo_json, '$.picture') WHEN 'failed' THEN json_set(undo_json, '$.picture', ?2) ELSE undo_json END,
					target_json = CASE json_extract(target_json, '$.picture') WHEN 'failed' THEN json_set(target_json, '$.picture', ?2) ELSE target_json END, version = version + 1, updated_at = ?3
					WHERE kind = 'picture' AND of_rev = ?1 AND 'failed' IN (json_extract(undo_json, '$.picture'), json_extract(target_json, '$.picture')) AND EXISTS (SELECT 1 FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?1 AND state = ?2)`,
			).bind(row.clearRev, to, now)]
			: []),
	]);
	const done = !!changed!.meta.changes;
	if (!done) {
		if (made) await deletePictureFile(env, row, made, { erasing: true });
		if (made) await db.prepare("DELETE FROM picture_copies WHERE rev = ?1 AND state <> 'used'").bind(made.rev).run();
		// Stays unless the picture was deleted: whoever was first may need it
		if (moves) await deletePictureFile(env, row, 'private');
		return 'changed';
	}
	await finishCopies(env, now, row.clearRev);
	return 'done';
}

/** Deletes the copies that have to go, or that were given up, from every cache too. Never throws: what fails is tried again. */
export async function finishCopies(env: PictureStateEnv, now = Date.now(), clearRev: string | null = null): Promise<{ removed: number; left: number }> {
	const out = { removed: 0, left: 0 };
	const db = env.SEARCH_DB;
	if (!db) return out;
	try {
		const { results } = await db.prepare(
			`SELECT c.rev, c.ext, c.clear_rev AS clearRev, c.state, c.tries, c.next_at AS nextAt, COALESCE(p.path, '') AS path, COALESCE(p.ext, c.ext) AS clearExt FROM picture_copies c LEFT JOIN ${PICTURE_BLUR_TABLE} p ON p.clear_rev = c.clear_rev
				WHERE c.state IN ('new', 'going') AND c.next_at <= ?1 AND (?2 IS NULL OR c.clear_rev = ?2) ORDER BY c.next_at LIMIT ${COPIES_A_RUN}`,
		).bind(now, clearRev).all<Copy & { clearRev: string; state: string; tries: number; nextAt: number; path: string; clearExt: string }>();
		for (const copy of results ?? []) {
			// From here on nobody takes it up
			const mine = await db.prepare("UPDATE picture_copies SET state = 'going', tries = tries + 1, next_at = ?4 WHERE rev = ?1 AND state = ?2 AND next_at = ?3").bind(copy.rev, copy.state, copy.nextAt, now + waitAfter(copy.tries + 1)).run();
			if (!mine.meta.changes) continue;
			try {
				if (!(await deletePictureFile(env, { path: copy.path, clearRev: copy.clearRev, ext: copy.clearExt }, copy))) throw new Error('No original of the picture was found: its copy stays');
				if ((await endAddress(env, copyUrl(env.MEDIA_PUBLIC_HOST!, { shownRev: copy.rev, shownExt: copy.ext }))) !== 'purged') throw new Error("Cloudflare's cache can't be emptied: no token is set");
				await db.prepare("DELETE FROM picture_copies WHERE rev = ?1 AND state = 'going'").bind(copy.rev).run();
				out.removed++;
			} catch (error) {
				out.left++;
				logger.warn('[PictureState] A copy is still to remove', { rev: copy.rev, tries: copy.tries + 1, error: error instanceof Error ? error.message : String(error) });
			}
		}
	} catch (error) {
		logger.warn('[PictureState] Copies to remove were not read', { error: error instanceof Error ? error.message : String(error) });
	}
	return out;
}
