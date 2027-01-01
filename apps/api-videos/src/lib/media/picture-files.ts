/**
 * The one place that deletes a file of an uploaded picture that stays (docs/features/blur-women.md §Uploaded pictures).
 *
 * The rule: a file goes only when another original was just seen, or the picture itself was deleted. The two originals are
 * not alike: the public one may go once the private one is there, but the private one only with its picture. If each could go
 * because of the other, two at work at the same time could take both.
 *
 * A file that no row names is nobody's: what a stopped try left. Once a day those are removed (sweepPictureFiles).
 */
import { clearPictureKey, newPictureRev, PICTURE_BLUR_TABLE, PICTURES_FOLDER, shownPictureKey, type PictureBlur } from '@al-ummah/shared-types';
import { BLUR_WOMEN_KEPT_KEY } from '../blur-women';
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

/** Was another original of it just seen, or is the picture itself deleted? */
export async function mayGo(env: PictureFilesEnv, picture: PictureIn, file: PictureFile): Promise<boolean> {
	if (file === 'public') return privateThere(env, picture);
	const row = await env.SEARCH_DB!.prepare(`SELECT clear FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev = ?`).bind(picture.clearRev).first<Pick<PictureBlur, 'clear'>>();
	if (!row) return true;
	if (file === 'private') return false;
	if (await privateThere(env, picture)) return true;
	const original = row.clear === 'public' ? await publicFile(env, picture.path) : null;
	await original?.leave();
	return !!original;
}

/** Of these folder names, the ones that a picture or a copy still has. */
async function namedOf(db: D1Database, revs: readonly string[]): Promise<Set<string>> {
	const among = '(SELECT value FROM json_each(?1))';
	const { results } = await db.prepare(
		`SELECT clear_rev AS rev FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev IN ${among} UNION SELECT shown_rev FROM ${PICTURE_BLUR_TABLE} WHERE shown_rev IN ${among}
			UNION SELECT rev FROM picture_copies WHERE rev IN ${among}`,
	).bind(JSON.stringify(revs)).all<{ rev: string }>();
	return new Set(results.map(({ rev }) => rev));
}

/**
 * Deletes one file of a picture. False: it stays, as it may be the last original. Throws when that can't be told or the
 * deletion fails. `erasing`: the picture itself is being deleted (picture-blur.ts erasePicture), or nothing names the file.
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

/** A file this young may belong to work that goes on */
const SWEEP_AFTER_MS = 24 * 3600 * 1000;
/**
 * A private original waits this long after it was first found without a row. After the database was restored to an
 * earlier point it can be the last original, and the daily item on the Errors page says that it waits.
 */
export const PRIVATE_WAITS_MS = 7 * 24 * 3600 * 1000;
const SWEEP_PAGES = 10;
/** Leftovers are rare. More than this in one run says that the rows are wrong (a restored database), not the files */
export const SWEEP_MAX = 100;
/** Public copies go after a day, so for them more than a few are enough to doubt the rows, also more than a few originals that wait */
export const PUBLIC_FEW = 10;
/** Only what this feature stores; the grey picture has another name */
const SWEPT = { MEDIA_PRIVATE: /^priv\/pictures\/([0-9a-f]{16})\/clear\.[a-z]+$/, MEDIA: /^pub\/pictures\/([0-9a-f]{16})\/picture\.[a-z]+$/ } as const;
/** When each waiting private original was first found without a row: key → time. Outside the database, so that a restore leaves it */
const WAITING_KEY = 'ops/picture-files-waiting.json';
/** Originals that wait and were not listed, looked up in one run */
const HEADS_A_RUN = 100;
/** While this object is there the sweep does nothing (POST /internal/blur-pictures/sweep) */
const STOPPED_KEY = 'ops/picture-sweep-stopped.json';

type SweepEnv = PictureFilesEnv & { global_settings?: R2Bucket };
type Waiting = Record<string, number>;
export interface PictureSweep {
	deleted: number;
	/** Private originals without a row, and when the first of them was found */
	waiting: number;
	since: number | null;
	stopped: boolean;
}

/** Throws when it can't be read: the week would begin again, or files go that should wait. */
async function readWaiting(env: SweepEnv): Promise<{ waiting: Waiting; etag?: string }> {
	const kept = await env.global_settings!.get(WAITING_KEY);
	return kept ? { waiting: await kept.json<Waiting>(), etag: kept.etag } : { waiting: {} };
}
const JSON_TYPE = { httpMetadata: { contentType: 'application/json' } };
const summary = (waiting: Waiting, deleted: number, stopped: boolean): PictureSweep => {
	const times = Object.values(waiting);
	return { deleted, waiting: times.length, since: times.length ? times.reduce((a, b) => Math.min(a, b)) : null, stopped };
};

/** To be stopped before a database is restored, and started again once its rows are right: then the week of each original begins again. */
export async function stopPictureSweep(env: SweepEnv, stop: boolean, now = Date.now()): Promise<void> {
	if (!env.global_settings) throw new Error('global_settings is not bound');
	if (stop) await env.global_settings.put(STOPPED_KEY, JSON.stringify({ at: new Date(now).toISOString() }), JSON_TYPE);
	else {
		await env.global_settings.delete(WAITING_KEY);
		await env.global_settings.delete(STOPPED_KEY);
	}
}

/**
 * Once a day: deletes the files of uploaded pictures that no row names, private originals only after a week in which
 * they had none. None while the switch has never been on, or while it is stopped.
 * A run lists so many pages of each folder from a random place on, so that all of a large one has its turn. Throws, and
 * has deleted nothing, when the rows can't be read or too many files are without one.
 */
export async function sweepPictureFiles(env: SweepEnv, { now = Date.now(), pages = SWEEP_PAGES, pageSize = 1000, from = newPictureRev() } = {}): Promise<PictureSweep> {
	if (!env.SEARCH_DB || !(await env.global_settings?.head(BLUR_WOMEN_KEPT_KEY))) return summary({}, 0, false);
	const settings = env.global_settings!;
	const { waiting, etag } = await readWaiting(env);
	if (await settings.head(STOPPED_KEY)) return summary(waiting, 0, true);
	// A start since then took the dates away (stopPictureSweep): this run writes none back, and deletes nothing by them
	let mine = etag ?? (await settings.put(WAITING_KEY, '{}', { ...JSON_TYPE, onlyIf: { etagDoesNotMatch: '*' } }))?.etag;
	let before = JSON.stringify(waiting);
	const keep = async () => {
		const text = JSON.stringify(waiting);
		if (text === before || !mine) return;
		mine = (await settings.put(WAITING_KEY, text, { ...JSON_TYPE, onlyIf: { etagMatches: mine } }))?.etag;
		before = text;
	};
	const stopped = async () => !!(await settings.head(STOPPED_KEY)) || !mine || (await settings.head(WAITING_KEY))?.etag !== mine;
	const left: { bucket: keyof typeof SWEPT; key: string; rev: string }[] = [];
	const seen = new Set<string>();
	for (const [bucket, prefix] of [['MEDIA_PRIVATE', `priv/${PICTURES_FOLDER}/`], ['MEDIA', `pub/${PICTURES_FOLDER}/`]] as const) {
		const start = prefix + from;
		let cursor: string | undefined;
		let again = false;
		for (let page = 0; page < pages; page++) {
			const listed = await env[bucket]?.list({ prefix, limit: pageSize, ...(cursor ? { cursor } : again ? {} : { startAfter: start }) });
			if (!listed) break;
			const old = listed.objects.flatMap(({ key, uploaded }) => {
				const rev = SWEPT[bucket].exec(key)?.[1];
				return rev && uploaded.getTime() < now - SWEEP_AFTER_MS && !(again && key > start) ? [{ key, rev }] : [];
			});
			const named = old.length ? await namedOf(env.SEARCH_DB, old.map(({ rev }) => rev)) : new Set<string>();
			for (const { key, rev } of old) {
				if (bucket === 'MEDIA_PRIVATE') {
					seen.add(key);
					if (named.has(rev)) delete waiting[key];
					else if (now - (waiting[key] ??= now) >= PRIVATE_WAITS_MS) left.push({ bucket, key, rev });
				} else if (!named.has(rev)) left.push({ bucket, key, rev });
			}
			const open = left.filter((f) => f.bucket === 'MEDIA').length;
			if (left.length > SWEEP_MAX || open > PUBLIC_FEW) {
				await keep();
				throw new Error(`More than ${open > PUBLIC_FEW ? `${PUBLIC_FEW} public` : SWEEP_MAX} files of uploaded pictures have no row: none was deleted`);
			}
			cursor = listed.truncated ? listed.cursor : undefined;
			// Round to where it began: all of the folder was seen
			if (again && (!cursor || (listed.objects.at(-1)?.key ?? '') > start)) break;
			again ||= !cursor;
		}
	}
	await keep();
	let deleted = 0;
	const doubt = Object.keys(waiting).length > PUBLIC_FEW;
	// The listing took its time: rows may be back since
	const named = left.length ? await namedOf(env.SEARCH_DB, left.map(({ rev }) => rev)) : new Set<string>();
	for (const { bucket, key, rev } of left) {
		if (named.has(rev)) {
			delete waiting[key];
			continue;
		}
		if (bucket === 'MEDIA' && doubt) continue;
		if (await stopped()) {
			await keep();
			return { ...(await waitingPictureFiles(env)), deleted };
		}
		await env[bucket]!.delete(key);
		delete waiting[key];
		deleted++;
	}
	await keep();
	// Not listed: deleted another way meanwhile (the picture was erased), or in a part of the folder that had no turn. From
	// the same random place on, so that each has its turn
	const unseen = Object.keys(waiting).filter((key) => !seen.has(key)).sort();
	const first = unseen.findIndex((key) => key > `priv/${PICTURES_FOLDER}/${from}`);
	for (const key of (first > 0 ? [...unseen.slice(first), ...unseen.slice(0, first)] : unseen).slice(0, HEADS_A_RUN)) {
		if (!(await env.MEDIA_PRIVATE?.head(key))) delete waiting[key];
	}
	await keep();
	return mine ? summary(waiting, deleted, false) : { ...(await waitingPictureFiles(env)), deleted };
}

/** What waits, as the last run left it: for the daily item on the Errors page. */
export async function waitingPictureFiles(env: SweepEnv): Promise<PictureSweep> {
	if (!env.global_settings || !(await env.global_settings.head(BLUR_WOMEN_KEPT_KEY))) return summary({}, 0, false);
	return summary((await readWaiting(env)).waiting, 0, !!(await env.global_settings.head(STOPPED_KEY)));
}
