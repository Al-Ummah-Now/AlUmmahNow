/**
 * Uploaded pictures while women are blurred (docs/features/blur-women.md §Uploaded pictures): the rows of
 * `picture_blur` (shared-types blur-pictures.ts), which address an answer gives for a picture, and the end of a
 * picture's files.
 */
import {
	BLUR_WOMEN_LOCKED, clearPictureFile, clearPictureKey, GREY_PICTURE_KEY, mediaFrameUrl, newPictureRev, PICTURE_BLUR_TABLE, PICTURE_EXTS, PICTURES_FOLDER, pictureKey, pictureShown,
	shareCardId, shownPictureKey, type PictureBlur,
} from '@al-ummah/shared-types';
import { perTenant } from '@al-ummah/shared-types/per-tenant';
import { isBrandImageHost, isBrandSiteHost, type Brand } from '@al-ummah/tenancy';
import { blurWomenOn } from '../blur-women';
import { videosWebOrigin } from '../brand';
import { getSecret } from '../env-helpers';
import { isUploadRow } from '../csam/imageOwners';
import { logger } from '../logger';
import { imagePathInRoot, isOwnImage } from './imageFiles';
import { deletePictureFile } from './picture-files';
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

/** A cover on R2, whatever follows the end of its file name */
const UPLOADED_TO_R2 = /^\/pub\/thumbs\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.[a-z]+(?![A-Za-z0-9])/;
const ADDRESS = /^\s*(?:https?:)?[/\\]*([^/\\?#\s]+)([/\\][^?#]*)/i;
/** Ways to write a path that a browser reads as another one */
const DETOUR = /\\|\/\/|\/\.{1,2}(?:\/|$)/;
/** Where uploads go, under an environment's root; older avatars and imported covers lie at the root itself */
const UPLOADED = /^\/(?:(?:thumbnails|community-posts|channel-design)\/[A-Za-z0-9_-]+\/)?[^/]+$/;

/** An address' host as a browser reads it (no port, sign-in part or capitals) and its path as it is written. Null: no address. */
export function hostAndPath(address: string): { host: string; path: string } | null {
	const match = ADDRESS.exec(address);
	if (!match) return null;
	let host = match[1]!;
	if (!/^[a-z0-9.-]+$/i.test(host)) {
		try {
			host = new URL(`https://${host}/`).hostname;
		} catch {
			return null;
		}
	}
	return { host: host.toLowerCase().replace(/\.$/, ''), path: match[2]! };
}

/** An address encoded more often than this is not read, and not shown */
const MAX_ENCODED = 8;

/** With its encoded ASCII characters decoded until none is left, which is enough to find an address. Null: too often encoded. */
export function plainText(text: string): string | null {
	for (let i = 0; i <= MAX_ENCODED; i++) {
		if (!/%[2-7][0-9a-f]/i.test(text)) return text;
		text = text.replace(/%([2-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
	}
	return null;
}

/**
 * The row key of an uploaded picture's address, as in `image_owners`: any size of it, signed or not, with or without
 * the scheme (older imports). Null: not a picture of ours. '': where our pictures are, but no address an upload gets; no
 * row is ever its, so it is not shown.
 */
export function picturePath(url: string, brand: Brand, mediaHost: string | undefined): string | null {
	const address = url.includes('/') ? hostAndPath(url) : null;
	if (!address) return null;
	let { path } = address;
	if (address.host === mediaHost) {
		const plain = plainText(path);
		if (plain === null || DETOUR.test(plain)) return '';
		return UPLOADED_TO_R2.exec(plain)?.[0] ?? (/^\/pub\/thumbs(?:\/|$)/i.test(plain) ? '' : null);
	}
	if (!isBrandImageHost(brand, address.host)) return null;
	try {
		path = decodeURIComponent(path);
	} catch {
		// Older imports keep the title as it is, a lone % too
	}
	const key = pictureKey(path);
	return key && UPLOADED.test(imagePathInRoot(key)) ? key : '';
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
 * was lost. Their clear file stays where it is until then. Only this environment's own files (imageFiles.ts isOwnImage).
 * Best effort: the next answer that names one tries again.
 */
export async function notePictures(env: PictureEnv, paths: readonly string[], now = Date.now()): Promise<void> {
	const rows = paths.filter((path) => path.startsWith('/pub/thumbs/') || isOwnImage(env, path)).slice(0, MAX_NOTED).flatMap((path) => {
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

export const copyUrl = (host: string, p: Pick<PictureBlur, 'shownRev' | 'shownExt'>): string => `https://${host}/${shownPictureKey(p.shownRev!, p.shownExt!)}`;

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

/** What a grey picture's name is made from: the picture's path, or for one that is none of ours the address without its scheme. */
export const greyIdOf = (stored: string, brand: Brand, mediaHost: string | undefined): string => picturePath(stored, brand, mediaHost) || plainAddress(stored);
export const plainAddress = (stored: string): string => stored.replace(/^(?:https?:)?\/\//i, '');

/**
 * Names the grey picture that stands for an address without a row (`?n=`), so that a save finds which one it was. Keyed:
 * the name does not tell the address, and nobody can make the name of an address themselves. It is the same wherever the
 * picture stands. Null without the key.
 */
export async function greyNamer(env: PictureEnv): Promise<((id: string) => Promise<string>) | null> {
	const secret = env.MEDIA_SIGN_KEY ? await getSecret(env.MEDIA_SIGN_KEY as never, 'MEDIA_SIGN_KEY').catch(() => '') : '';
	if (!secret) return null;
	const text = new TextEncoder();
	const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return async (id) => [...new Uint8Array(await crypto.subtle.sign('HMAC', key, text.encode(`grey-picture:${id}`)))].slice(0, 12).map((byte) => byte.toString(16).padStart(2, '0')).join('');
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
			if (path === null && isBrandSiteHost(brand, hostAndPath(url)?.host ?? '')) continue;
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
	const key = pictureKey(path);
	const row = key ? (await readPictures(env, [key])).get(key) : undefined;
	return row?.clear === 'private' ? clearPictureKey(row) : null;
}

const PRIVATE_TTL_MS = 60 * 1000;
/** An answer waits no longer than this for the first read of an isolate */
export const FIRST_READ_MS = 100;
/** A read whose request ended may never answer: after this another is begun */
const READ_GIVEN_UP_MS = 10 * 1000;
const anyPrivate = perTenant<{ yes?: boolean; at: number; reading?: { since: number; done: Promise<boolean> } }>(() => ({ at: -Infinity }));

/** Never throws: where it can't be read, the last answer applies, or the default. */
async function readPrivate(env: PictureEnv): Promise<boolean> {
	const state = anyPrivate.value;
	try {
		state.yes = !!(await env.SEARCH_DB?.prepare(`SELECT 1 AS x FROM ${PICTURE_BLUR_TABLE} WHERE clear = 'private' LIMIT 1`).first());
	} catch (error) {
		logger.warn('[PictureBlur] Not known whether a picture is private; the last answer applies', { yes: state.yes, error: message(error) });
	}
	state.at = Date.now();
	return state.yes ?? !BLUR_WOMEN_LOCKED;
}

/**
 * Is there a picture whose clear file left its public address? Until the switch has been on once there is none, and then
 * no answer is read while it is off. At most a minute old.
 */
export async function somePrivate(env: PictureEnv): Promise<boolean> {
	const { yes, at } = anyPrivate.value;
	return yes !== undefined && Date.now() - at < PRIVATE_TTL_MS ? yes : readPrivate(env);
}

/**
 * The same for an answer, which does not wait for it: the last answer known, renewed beside it (`later` keeps the Worker
 * alive for that). The first read of an isolate is given FIRST_READ_MS; without an answer then, nobody can have turned
 * the feature on while it is locked, and once it is not, the rows are asked.
 */
export async function somePrivateKnown(env: PictureEnv, later: (work: Promise<unknown>) => void): Promise<boolean> {
	const state = anyPrivate.value;
	const { yes } = state;
	if (Date.now() - state.at < PRIVATE_TTL_MS) return yes ?? !BLUR_WOMEN_LOCKED;
	// One read for all the answers that are on their way
	if (!state.reading || Date.now() - state.reading.since > READ_GIVEN_UP_MS) {
		const reading = { since: Date.now(), done: readPrivate(env) };
		state.reading = reading;
		later(reading.done.then(() => void (state.reading === reading && (state.reading = undefined))));
	}
	if (yes !== undefined) return yes;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const first = await Promise.race([state.reading.done, new Promise<boolean>((done) => (timer = setTimeout(() => done(!BLUR_WOMEN_LOCKED), FIRST_READ_MS)))]);
	clearTimeout(timer);
	return first;
}

/** For tests */
export function forgetPictures(): void {
	anyPrivate.value = { at: -Infinity };
	greyThere.value = false;
}

const IN_TEXT = /https?:\/\/[^\s"'<>()]+/gi;
const PUNCTUATION = '.,;:!?*|]}…،؛؟';

/** The addresses inside a longer text, each with its place; the punctuation after one is the text's. */
export function* addressesIn(text: string): Generator<{ part: string; index: number }> {
	for (const match of text.matchAll(IN_TEXT)) {
		let end = match[0].length;
		while (PUNCTUATION.includes(match[0][end - 1]!)) end--;
		yield { part: match[0].slice(0, end), index: match.index };
	}
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface Named {
	holder: { [key: string]: Json };
	field: string;
	/** The fields and list places that lead to it */
	place: string[];
	path: string;
	/** It stands in a longer text: this part of it */
	part?: string;
}

/** Every uploaded picture that a record or an answer names. */
export function picturesNamed(body: Json, env: Pick<PictureEnv, 'MEDIA_PUBLIC_HOST'>, brand: Brand): Named[] {
	const found: Named[] = [];
	const walk = (node: Json, above: string[]): void => {
		if (!node || typeof node !== 'object') return;
		const holder = node as { [key: string]: Json };
		for (const [field, value] of Object.entries(node)) {
			const place = [...above, field];
			if (typeof value !== 'string') walk(value as Json, place);
			else {
				const whole = /^(?:https?:)?\/\/\S+$|^[^/\s]+\//i.test(value) ? picturePath(value, brand, env.MEDIA_PUBLIC_HOST) : null;
				if (whole) found.push({ holder, field, place, path: whole });
				else for (const { part } of addressesIn(value)) {
					const path = picturePath(part, brand, env.MEDIA_PUBLIC_HOST);
					if (path) found.push({ holder, field, place, path, part });
				}
			}
		}
	};
	walk(body, []);
	return found;
}

/** The address for somebody who may see the picture clear. Null: the stored one still works. */
export async function clearAddress(env: PictureEnv, row: PictureBlur | undefined): Promise<string | null> {
	if (row?.clear !== 'private') return null;
	return row.state === 'none' && pictureShown(row) === 'copy' && env.MEDIA_PUBLIC_HOST ? copyUrl(env.MEDIA_PUBLIC_HOST, row) : clearUrl(env, row);
}

/** Of these pictures, the ones that `userId` uploaded. A row guessed from a record (isUploadRow) proves nothing. */
export async function uploadedBy(env: PictureEnv, userId: string | null | undefined, paths: readonly string[]): Promise<Set<string>> {
	if (!userId || !paths.length || !env.SEARCH_DB) return new Set();
	const { results } = await env.SEARCH_DB.prepare('SELECT path, created_at AS at FROM image_owners WHERE owner_id = ?1 AND path IN (SELECT value FROM json_each(?2))').bind(userId, JSON.stringify(paths)).all<{ path: string; at: string }>();
	return new Set((results ?? []).filter((row) => isUploadRow(row.at)).map((row) => row.path));
}

/**
 * The same pictures while the switch is off: those whose clear file is private are no longer at the address the records
 * keep, and get a signed one.
 */
export async function clearPicturesInText(text: string, env: PictureEnv, brand: Brand): Promise<string> {
	const body = JSON.parse(text) as Json;
	const found = picturesNamed(body, env, brand);
	const rows = await readPictures(env, [...new Set(found.map((f) => f.path))]);
	let changed = false;
	for (const { holder, field, path, part } of found) {
		const url = await clearAddress(env, rows.get(path));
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
	const known = new Set((results ?? []).flatMap((row) => [row.clearRev, row.shownRev]));
	const others = [...new Set(revs)].filter((rev) => !known.has(rev));
	// The copy of a picture that somebody decided about: an app or a report may still hold its address. Only pictures have
	// these; asked with `kind`, the database would read every case
	const copies = others.length
		? (await env.SEARCH_DB!.prepare("SELECT subject AS path, kept_rev AS clearRev, drop_rev AS shownRev FROM blur_cases WHERE kept_rev IN (SELECT value FROM json_each(?1)) OR drop_rev IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(others)).all<{ path: string; clearRev: string | null; shownRev: string | null }>()).results ?? []
		: [];
	const stored = new Map<string, string>();
	for (const { path, clearRev, shownRev } of [...(results ?? []), ...copies]) {
		const url = path.startsWith('/pub/') ? `https://${mediaHost}${path}` : `${origin}${path.split('/').map(encodeURIComponent).join('/')}`;
		for (const rev of [clearRev, shownRev]) if (rev) stored.set(rev, url);
	}
	return stored;
}

/** Takes every step, in order, whatever becomes of the others; then throws if one failed, naming each. */
export async function everyStep<T extends unknown[]>(...steps: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
	const done: unknown[] = [];
	const failed: string[] = [];
	for (const step of steps) {
		try {
			done.push(await step());
		} catch (error) {
			done.push(undefined);
			failed.push(message(error));
		}
	}
	if (failed.length) throw new Error(failed.join('; '));
	return done as T;
}

/**
 * A picture's address whose file is gone: the share cards made from it, and both in Cloudflare's cache, with any query.
 * Throws when a step fails; 'not_configured' without a token.
 */
export async function endAddress(env: PictureEnv, url: string): Promise<'purged' | 'not_configured'> {
	const urls = [url, `${videosWebOrigin(env)}/og/i/${shareCardId(url)}.jpg`];
	const [, files, prefixes] = await everyStep(
		async () => {
			const cards = env.videos ? await shareCardKeys(env.videos, [url]) : [];
			if (cards.length) await env.videos!.delete(cards);
		},
		() => purgeCdnOrThrow(env as never, { files: urls }),
		() => purgeCdnOrThrow(env as never, { prefixes: urls.map((one) => one.replace(/^https:\/\//, '')) }),
	);
	return files === 'purged' && prefixes === 'purged' ? 'purged' : 'not_configured';
}

/** What people said and decided about a picture or a video, with the copies kept for it. Its row goes last, as it names them. */
export async function eraseCase(env: PictureEnv, kind: 'picture' | 'video', subject: string): Promise<void> {
	const one = await env.SEARCH_DB?.prepare('SELECT id, of_rev AS ofRev, kept_rev AS keptRev, kept_ext AS keptExt, drop_rev AS dropRev, drop_ext AS dropExt FROM blur_cases WHERE kind = ? AND subject = ?').bind(kind, subject).first<Record<'id' | 'ofRev' | 'keptRev' | 'keptExt' | 'dropRev' | 'dropExt', string | null>>();
	if (!one) return;
	const copies = [[one.keptRev, one.keptExt], [one.dropRev, one.dropExt]].flatMap(([rev, ext]) => (rev && ext ? [{ rev, ext }] : []));
	const deleteCopy = (copy: (typeof copies)[number]) => deletePictureFile(env, { path: subject, clearRev: one.ofRev!, ext: copy.ext }, copy, { erasing: true });
	for (const copy of copies) {
		await deleteCopy(copy);
		if (env.MEDIA_PUBLIC_HOST) await endAddress(env, copyUrl(env.MEDIA_PUBLIC_HOST, { shownRev: copy.rev, shownExt: copy.ext }));
	}
	const db = env.SEARCH_DB!;
	await db.batch([
		db.prepare('DELETE FROM blur_requests WHERE case_id = ?').bind(one.id),
		db.prepare('DELETE FROM blur_case_log WHERE case_id = ?').bind(one.id),
		// A copy named since the read above: again
		db.prepare('DELETE FROM blur_cases WHERE id = ?1 AND kept_rev IS ?2 AND drop_rev IS ?3').bind(one.id, one.keptRev, one.dropRev),
	]);
	if (await db.prepare('SELECT 1 AS x FROM blur_cases WHERE id = ?').bind(one.id).first()) return eraseCase(env, kind, subject);
	// Whoever stored one between the two steps above found it named and left it
	for (const copy of copies) await deleteCopy(copy);
}

/**
 * The end of a picture's private clear file, its copy and its row: the file at its own address is the caller's. The row
 * goes last, so a try that stops is done again. Throws when something may be left.
 */
export async function erasePicture(env: PictureEnv, stored: string): Promise<void> {
	const path = pictureKey(stored) ?? stored;
	await eraseCase(env, 'picture', path);
	const row = (await readPictures(env, [path])).get(path);
	if (!row) return;
	// Whatever the row says: a check that stopped halfway may have stored it already
	if (env.MEDIA_PRIVATE) await deletePictureFile(env, row, 'private', { erasing: true });
	else if (row.clear === 'private') throw new Error('The private media bucket is not bound');
	if (row.shownRev && row.shownExt) {
		await deletePictureFile(env, row, { rev: row.shownRev, ext: row.shownExt }, { erasing: true });
		if (env.MEDIA_PUBLIC_HOST) {
			await endAddress(env, copyUrl(env.MEDIA_PUBLIC_HOST, row));
		}
	}
	// A check that ends now finds no row and removes the copy it made. One that ended since the read above, also with the copy it had named before: again
	const gone = await env.SEARCH_DB!.prepare(`DELETE FROM ${PICTURE_BLUR_TABLE} WHERE path = ?1 AND clear = ?2 AND shown_rev IS ?3 AND state = ?4`).bind(path, row.clear, row.shownRev, row.state).run();
	if (!gone.meta.changes) return erasePicture(env, path);
	// Whoever stored one between the two steps above saw the row and left it
	if (env.MEDIA_PRIVATE) await deletePictureFile(env, row, 'private');
	if (row.shownRev && row.shownExt) await deletePictureFile(env, row, { rev: row.shownRev, ext: row.shownExt }, { erasing: true });
}

/** Is the clear file of the picture at this path kept privately? Then it must not be stored at its public address again. */
export const keptPrivately = async (env: PictureEnv, path: string): Promise<boolean> => !!(await unlessNone(env, () => privateKeyOf(env, path)));

/** The database is away: no reason to stop while no picture can be private, which is so until the switch has been on. */
async function unlessNone<T>(env: PictureEnv, ask: () => Promise<T>): Promise<T | undefined> {
	try {
		return await ask();
	} catch (error) {
		if ((await blurWomenOn(env)) || (await somePrivate(env))) throw error;
		logger.warn('[PictureBlur] Not known whether the picture is private; none is while the feature has not been on', { error: message(error) });
		return undefined;
	}
}

/** A file was just stored at this path. Where its check ended meanwhile, it is marked to remove once more (picture-check.ts finishRemovals). */
export async function markIfPrivate(env: PictureEnv, path: string): Promise<void> {
	await unlessNone(env, async () => env.SEARCH_DB?.prepare(`UPDATE ${PICTURE_BLUR_TABLE} SET public_left = 1, attempts = 0, next_at = 0 WHERE path = ?1 AND clear = 'private'`).bind(pictureKey(path) ?? path).run());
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
