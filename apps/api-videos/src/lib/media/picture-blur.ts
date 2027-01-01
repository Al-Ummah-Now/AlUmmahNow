/**
 * Uploaded pictures while women are blurred (docs/features/blur-women.md §Uploaded pictures): the rows of
 * `picture_blur` (shared-types blur-pictures.ts), which address an answer gives for a picture, and the end of a
 * picture's files.
 */
import {
	clearPictureFile, clearPictureKey, GREY_PICTURE_KEY, mediaFrameUrl, newPictureRev, PICTURE_BLUR_TABLE, PICTURE_EXTS, PICTURES_FOLDER, pictureShown,
	shownPictureKey, tenantMap, type PictureBlur,
} from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { isBrandImageHost, isBrandSiteHost, type Brand } from '@al-ummah/tenancy';
import { getSecret } from '../env-helpers';
import { logger } from '../logger';
import { purgeCdnOrThrow } from './r2-delivery';
import { shareCardKeys } from './share-cards';

export interface PictureEnv {
	SEARCH_DB?: D1Database;
	videos?: R2Bucket;
	MEDIA?: R2Bucket;
	MEDIA_PRIVATE?: R2Bucket;
	MEDIA_PUBLIC_HOST?: string;
	MEDIA_SIGN_KEY?: unknown;
}

const COLUMNS = 'path, state, clear, clear_rev AS clearRev, ext, shown_rev AS shownRev, shown_ext AS shownExt';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const UPLOADED_TO_R2 = /^\/pub\/thumbs\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.[a-z]+$/;
const PICTURE_ADDRESS = /^(?:https?:)?(?:\/\/)?([a-z0-9.-]+)(\/[^?#]+)/i;

/**
 * The row key of an uploaded picture's address, as in `image_owners`: any size of it, signed or not, with or without
 * the scheme (older imports). Null: not a picture of ours.
 */
export function picturePath(url: string, brand: Brand, mediaHost: string | undefined): string | null {
	const match = PICTURE_ADDRESS.exec(url);
	if (!match) return null;
	const host = match[1]!.toLowerCase();
	if (host === mediaHost) return UPLOADED_TO_R2.test(match[2]!) ? match[2]! : null;
	if (!isBrandImageHost(brand, host)) return null;
	try {
		return decodeURIComponent(match[2]!);
	} catch {
		// Older imports keep the title as it is, a lone % too
		return match[2]!;
	}
}

export async function readPictures(env: PictureEnv, paths: readonly string[]): Promise<Map<string, PictureBlur>> {
	if (!paths.length || !env.SEARCH_DB) return new Map();
	const { results } = await env.SEARCH_DB.prepare(`SELECT ${COLUMNS} FROM ${PICTURE_BLUR_TABLE} WHERE path IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(paths)).all<PictureBlur>();
	return new Map((results ?? []).map((row) => [row.path, row]));
}

/** Pictures put in line for a check by one answer that names them */
export const MAX_NOTED = 50;

/**
 * Pictures without a row, met while the switch is on, wait for a check from now on: one uploaded before, or whose row
 * was lost. Their clear file stays where it is until then. Best effort: the next answer that names one tries again.
 */
export async function notePictures(env: PictureEnv, paths: readonly string[], now = Date.now()): Promise<void> {
	const rows = paths.slice(0, MAX_NOTED).flatMap((path) => {
		const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase();
		return (PICTURE_EXTS as readonly (string | undefined)[]).includes(ext) ? [{ path, rev: newPictureRev(), ext }] : [];
	});
	if (!rows.length || !env.SEARCH_DB) return;
	try {
		await env.SEARCH_DB.prepare(
			`INSERT OR IGNORE INTO ${PICTURE_BLUR_TABLE} (path, clear, clear_rev, ext, created_at, updated_at)
				SELECT json_extract(value, '$.path'), 'public', json_extract(value, '$.rev'), json_extract(value, '$.ext'), ?2, ?2 FROM json_each(?1)`,
		).bind(JSON.stringify(rows), now).run();
	} catch (error) {
		logger.warn('[PictureBlur] Pictures not put in line for a check', { pictures: rows.length, error: message(error) });
	}
}

export const copyUrl = (host: string, p: PictureBlur): string => `https://${host}/${shownPictureKey(p.shownRev!, p.shownExt!)}`;

/** The clear picture, signed for a few hours. */
export async function clearUrl(env: PictureEnv, p: PictureBlur): Promise<string | null> {
	const key = env.MEDIA_PUBLIC_HOST ? await getSecret(env.MEDIA_SIGN_KEY as never, 'MEDIA_SIGN_KEY').catch(() => '') : '';
	return key ? mediaFrameUrl(env.MEDIA_PUBLIC_HOST!, PICTURES_FOLDER, p.clearRev, key, undefined, clearPictureFile(p)) : null;
}

/** 16 x 9 grey pixels */
const GREY = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAAAAAAeQfPuAAAAD0lEQVR42mNoQAMMg0QAAIXUSAG1CN3UAAAAAElFTkSuQmCC';
const greyThere = perTenant(() => false);

/** A picture that is not checked is shown as a grey one: a field left out would be saved back as "no picture" by an app. */
export async function greyUrl(env: PictureEnv): Promise<string | null> {
	if (!env.MEDIA_PUBLIC_HOST) return null;
	if (!greyThere.value && env.MEDIA) {
		try {
			if (!(await env.MEDIA.head(GREY_PICTURE_KEY))) {
				await env.MEDIA.put(GREY_PICTURE_KEY, Uint8Array.from(atob(GREY), (c) => c.charCodeAt(0)), { httpMetadata: { contentType: 'image/png', cacheControl: 'public, max-age=31536000, immutable' } });
			}
			greyThere.value = true;
		} catch (error) {
			logger.warn('[PictureBlur] The grey picture is not stored', { error: message(error) });
		}
	}
	return `https://${env.MEDIA_PUBLIC_HOST}/${GREY_PICTURE_KEY}`;
}

/** `waits`: nothing of it may be shown yet; `rev` names it in the grey picture's address (storedPicturesInText) */
export type Shown = { url: string } | 'original' | { waits: string; failed: boolean };

/** What everyone gets of each picture while the switch is on. Missing: nothing is known of it, so nothing is shown. */
export async function shownPictures(env: PictureEnv, paths: readonly string[]): Promise<Map<string, Shown>> {
	const shown = new Map<string, Shown>();
	if (!paths.length) return shown;
	let rows: Map<string, PictureBlur>;
	try {
		rows = await readPictures(env, paths);
	} catch (error) {
		logger.warn('[PictureBlur] Rows not read; the pictures are grey', { pictures: paths.length, error: message(error) });
		return shown;
	}
	const fill = (found: Map<string, PictureBlur>) => {
		for (const [path, row] of found) {
			const what = pictureShown(row);
			if (what === 'original') shown.set(path, what);
			else if (what === 'copy' && env.MEDIA_PUBLIC_HOST) shown.set(path, { url: copyUrl(env.MEDIA_PUBLIC_HOST, row) });
			else shown.set(path, { waits: row.clearRev, failed: row.state === 'failed' });
		}
	};
	fill(rows);
	const unknown = paths.filter((path) => !rows.has(path));
	if (unknown.length) {
		await notePictures(env, unknown);
		// Read, not taken from what was written: another answer may have been first
		fill(await readPictures(env, unknown).catch(() => new Map()));
	}
	return shown;
}

/**
 * The pictures of something that leaves the site by another way than an answer (a social post, a feed, a webhook): the
 * address to send, `waits` until its check ends, or null for one that may not be sent. The switch is off: as stored,
 * but for a picture whose clear file is private, which goes out as its copy.
 */
export async function picturesToSend(env: PictureEnv, urls: readonly string[], on: boolean, brand: Brand): Promise<Map<string, string | 'waits' | null>> {
	const out = new Map<string, string | 'waits' | null>(urls.map((url) => [url, url]));
	if (!urls.length || (!on && !(await somePrivate(env)))) return out;
	const paths = new Map(urls.map((url) => [url, picturePath(url, brand, env.MEDIA_PUBLIC_HOST)]));
	const ours = [...new Set([...paths.values()].filter((path): path is string => !!path))];
	const shown = on ? await shownPictures(env, ours) : new Map<string, Shown>();
	const rows = on ? new Map<string, PictureBlur>() : await readPictures(env, ours);
	for (const [url, path] of paths) {
		if (on) {
			const what = path ? shown.get(path) : undefined;
			if (what === 'original') continue;
			// Our own site's pictures are trusted (drawn cards, the CMS); nobody checks one at another site
			if (!path && isBrandSiteHost(brand, PICTURE_ADDRESS.exec(url)?.[1]?.toLowerCase() ?? '')) continue;
			if (!what) out.set(url, path ? 'waits' : null);
			else out.set(url, 'url' in what ? what.url : what.failed ? null : 'waits');
			continue;
		}
		const row = path ? rows.get(path) : undefined;
		if (row?.clear === 'private') out.set(url, row.shownRev && row.shownExt && env.MEDIA_PUBLIC_HOST ? copyUrl(env.MEDIA_PUBLIC_HOST, row) : await clearUrl(env, row));
	}
	return out;
}

/** Of these addresses, the ones whose clear file is private, each with the signed one that our own servers and reviewers can load. */
export async function privateFiles(env: PictureEnv, urls: readonly string[], brand: Brand): Promise<Record<string, string>> {
	if (!(await somePrivate(env))) return {};
	const paths = new Map(urls.flatMap((url) => {
		const path = picturePath(url, brand, env.MEDIA_PUBLIC_HOST);
		return path ? [[url, path] as const] : [];
	}));
	const rows = await readPictures(env, [...new Set(paths.values())]);
	const files: Record<string, string> = {};
	for (const [url, path] of paths) {
		const row = rows.get(path);
		const signed = row?.clear === 'private' ? await clearUrl(env, row) : null;
		if (signed) files[url] = signed;
	}
	return files;
}

export const loadableUrl = async (env: PictureEnv, url: string, brand: Brand): Promise<string> => (await privateFiles(env, [url], brand))[url] ?? url;

/** The key of a picture's clear file in the private bucket, when it is there. */
export async function privateKeyOf(env: Pick<PictureEnv, 'SEARCH_DB'>, path: string): Promise<string | null> {
	const row = (await readPictures(env, [path])).get(path);
	return row?.clear === 'private' ? clearPictureKey(row) : null;
}

const PRIVATE_TTL_MS = 60 * 1000;
const anyPrivate = tenantMap<'any', { yes: boolean; at: number }>();

/**
 * Is there a picture whose clear file left its public address? Asked at most once a minute: until the switch has been
 * on once there is none, and then no answer is read while it is off.
 */
export async function somePrivate(env: PictureEnv): Promise<boolean> {
	const kept = anyPrivate.get('any');
	if (kept && Date.now() - kept.at < PRIVATE_TTL_MS) return kept.yes;
	let yes = kept?.yes ?? false;
	try {
		yes = !!(await env.SEARCH_DB?.prepare(`SELECT 1 AS x FROM ${PICTURE_BLUR_TABLE} WHERE clear = 'private' LIMIT 1`).first());
	} catch (error) {
		logger.warn('[PictureBlur] Not known whether a picture is private; the last answer applies', { yes, error: message(error) });
	}
	anyPrivate.set('any', { yes, at: Date.now() });
	return yes;
}

/** For tests */
export function forgetPictures(): void {
	anyPrivate.clear();
	greyThere.value = false;
}

const IN_TEXT = /https?:\/\/[^\s"'<>()]+/g;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * The same pictures for an answer that may show them clear (the switch is off, or the editor's own answer): those whose
 * clear file is private are no longer at the address the records keep, and get a signed one.
 */
export async function clearPicturesInText(text: string, env: PictureEnv, brand: Brand): Promise<string> {
	const body = JSON.parse(text) as Json;
	const found: { holder: { [key: string]: Json }; field: string; path: string; part?: string }[] = [];
	const walk = (node: Json): void => {
		if (!node || typeof node !== 'object') return;
		const holder = node as { [key: string]: Json };
		for (const [field, value] of Object.entries(node)) {
			if (typeof value !== 'string') walk(value as Json);
			else {
				const whole = /^(?:https?:)?\/\/\S+$|^[^/\s]+\//.test(value) ? picturePath(value, brand, env.MEDIA_PUBLIC_HOST) : null;
				if (whole) found.push({ holder, field, path: whole });
				else for (const [part] of value.matchAll(IN_TEXT)) {
					const path = picturePath(part, brand, env.MEDIA_PUBLIC_HOST);
					if (path) found.push({ holder, field, path, part });
				}
			}
		}
	};
	walk(body);
	const rows = await readPictures(env, [...new Set(found.map((f) => f.path))]);
	let changed = false;
	for (const { holder, field, path, part } of found) {
		const row = rows.get(path);
		if (row?.clear !== 'private') continue;
		const url = row.state === 'none' && pictureShown(row) === 'copy' && env.MEDIA_PUBLIC_HOST ? copyUrl(env.MEDIA_PUBLIC_HOST, row) : await clearUrl(env, row);
		if (!url) continue;
		holder[field] = part ? (holder[field] as string).replace(part, () => url) : url;
		changed = true;
	}
	return changed ? JSON.stringify(body) : text;
}

/** The stored address of each picture, by the folder name of its clear file or of its copy. */
export async function storedUrls(env: Pick<PictureEnv, 'SEARCH_DB'>, revs: readonly string[], mediaHost: string, origin: string): Promise<Map<string, string>> {
	const { results } = await env.SEARCH_DB!.prepare(
		`SELECT path, clear_rev AS clearRev, shown_rev AS shownRev FROM ${PICTURE_BLUR_TABLE} WHERE clear_rev IN (SELECT value FROM json_each(?1)) OR shown_rev IN (SELECT value FROM json_each(?1))`,
	).bind(JSON.stringify([...new Set(revs)])).all<{ path: string; clearRev: string; shownRev: string | null }>();
	const stored = new Map<string, string>();
	for (const { path, clearRev, shownRev } of results ?? []) {
		const url = path.startsWith('/pub/') ? `https://${mediaHost}${path}` : `${origin}${path.split('/').map(encodeURIComponent).join('/')}`;
		for (const rev of [clearRev, shownRev]) if (rev) stored.set(rev, url);
	}
	return stored;
}

/** What answers show in place of a stored address, each naming the picture's row */
const SHOWN_ADDRESS = /^https?:\/\/([^/?#]+)\/(?:pub\/pictures\/([A-Za-z0-9_-]+)\/picture\.[a-z]+(?:\?p=([A-Za-z0-9_-]+))?|priv\/[^/?#]+\/pictures\/([A-Za-z0-9_-]+)\/clear\.[a-z]+)$/;

/**
 * What an app saves, with each picture's stored address in place of the one it was shown: an app that saves a profile, a
 * playlist or a post sends back every address it was given. One that belongs to no picture is left out, which changes nothing.
 */
export async function storedPicturesInText(text: string, env: PictureEnv, origin: string): Promise<string> {
	// Some apps write "/" as "\/"
	if (!env.MEDIA_PUBLIC_HOST || !/\/pictures\\?\//.test(text)) return text;
	let body: Json;
	try {
		body = JSON.parse(text) as Json;
	} catch {
		// The endpoint refuses it in its own words
		return text;
	}
	const found: { holder: { [key: string]: Json }; field: string; rev: string; part: string }[] = [];
	const walk = (node: Json): void => {
		if (!node || typeof node !== 'object') return;
		for (const [field, value] of Object.entries(node)) {
			if (typeof value !== 'string') walk(value as Json);
			else for (const [part] of value.matchAll(IN_TEXT)) {
				const [, host, shown, waiting, clear] = SHOWN_ADDRESS.exec(part) ?? [];
				if (host === env.MEDIA_PUBLIC_HOST) found.push({ holder: node as { [key: string]: Json }, field, rev: clear ?? waiting ?? shown!, part });
			}
		}
	};
	walk(body);
	if (!found.length) return text;
	const stored = await storedUrls(env, found.map((f) => f.rev), env.MEDIA_PUBLIC_HOST, origin);
	for (const { holder, field, rev, part } of found) {
		const url = stored.get(rev);
		if (url) holder[field] = (holder[field] as string).replace(part, () => url);
		else if (holder[field] === part && !Array.isArray(holder)) delete holder[field];
	}
	return JSON.stringify(body);
}

/**
 * The end of a picture's private clear file, its copy and its row: the file at its own address is the caller's. The row
 * goes last, so a try that stops is done again. Throws when something may be left.
 */
export async function erasePicture(env: PictureEnv, path: string): Promise<void> {
	const row = (await readPictures(env, [path])).get(path);
	if (!row) return;
	if (row.clear === 'private') {
		if (!env.MEDIA_PRIVATE) throw new Error('The private media bucket is not bound');
		await env.MEDIA_PRIVATE.delete(clearPictureKey(row));
	}
	if (row.shownRev && row.shownExt) {
		if (!env.MEDIA) throw new Error('The media bucket is not bound');
		await env.MEDIA.delete(shownPictureKey(row.shownRev, row.shownExt));
		if (env.MEDIA_PUBLIC_HOST) {
			const url = copyUrl(env.MEDIA_PUBLIC_HOST, row);
			const cards = env.videos ? await shareCardKeys(env.videos, [url]) : [];
			if (cards.length) await env.videos!.delete(cards);
			await purgeCdnOrThrow(env as never, { files: [url] });
		}
	}
	// A check that ends now finds no row and removes the copy it made. One that ended since the read above: again
	const gone = await env.SEARCH_DB!.prepare(`DELETE FROM ${PICTURE_BLUR_TABLE} WHERE path = ?1 AND clear = ?2 AND shown_rev IS ?3`).bind(path, row.clear, row.shownRev).run();
	if (!gone.meta.changes) await erasePicture(env, path);
}

/** The pictures of one folder (`/a/b/`) that have a row: a private one is in no list of the image storage. */
export async function picturePathsUnder(env: PictureEnv, folder: string): Promise<string[]> {
	if (!env.SEARCH_DB) return [];
	// '0' follows '/'
	const { results } = await env.SEARCH_DB.prepare(`SELECT path FROM ${PICTURE_BLUR_TABLE} WHERE path > ?1 AND path < ?2`).bind(folder, `${folder.slice(0, -1)}0`).all<{ path: string }>();
	return (results ?? []).map((row) => row.path);
}

/** Every picture of a folder whose files are deleted by their prefix (`pub/thumbs/<videoId>/`). */
export async function erasePicturesUnder(env: PictureEnv, folder: string): Promise<void> {
	for (const path of await picturePathsUnder(env, folder)) await erasePicture(env, path);
}
