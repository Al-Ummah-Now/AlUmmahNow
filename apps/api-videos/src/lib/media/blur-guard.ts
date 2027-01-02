/**
 * No answer names the clear version of a video that has a blurred one (docs/features/blur-women.md §The guard). A
 * video's addresses are stored in many places (the record, lists, the search index, playlists), and each of
 * them shows the clear version's folder, from which its stream can be worked out. So no list is changed:
 * every JSON answer passes here once. A cover or a stream of such a video becomes the blurred version's; any other file
 * of it is left out. A video without a blurred version stays as it is. Where it can't be told, the address is left out.
 *
 * An uploaded picture (a cover, an avatar, a banner, a picture of a post) has its own check (picture-blur.ts): with a woman
 * it is shown as its blurred copy, any other as it is.
 */
import { blurPlay, blurView, INDEX_REPAIRS_TABLE, isMediaVideoId, MEDIA_MASTER, MEDIA_PREVIEW, MEDIA_THUMBNAIL, SEARCH_TABLES, tenantMap, type BlurPlay, type BlurSummary, type MediaAccess, type PictureBlur } from '@al-ummah/shared-types';
import { bunnyOwnerResolver } from '../../middleware/bunny-signing';
import { unsignedBunnyUrl, VIDEO_ID } from '../bunny-signing';
import { brandOfEnv, isBrandImageHost } from '@al-ummah/tenancy';
import { blurWomenOn } from '../blur-women';
import { logger } from '../logger';
import type { BlurDecisions } from './blur-decisions';
import { imagePathInRoot } from './imageFiles';
import { addressesIn, clearAddress, greyUrl, hostAndPath, picturePath, plainText, readPictures, shownPictures, uploadedBy } from './picture-blur';

/** Fields that hold a picture of the object's video: the two URL signers' list */
const COVER_FIELDS = new Set(['thumbnailUrl', 'thumbnail', 'previewUrl', 'poster', 'videoThumbnail']);
const COVER_MAP_FIELD = 'thumbnailSizes';
/** Frames to choose a cover from: videoFetch gives them only to those who edit the video */
const EDITOR_FIELDS = new Set(['thumbnailChoices']);
const IMAGE_FILE = /\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i;
/** A playlist of the whole video, not one of a single quality or sound track */
const STREAM_FILE = /^[^/]+\.m3u8$/i;
/** `<pub|dl|priv/token>/<videoId>/<rev>/<file>` on the media host, or its bare key (the index's `mp4Path`) */
const MEDIA_FILE = /^(?:https?:\/\/([^/?#]+)\/)?(?:pub|dl|priv\/[^/?#]+)\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/([^?#]+)/;
const BUNNY_FILE = new RegExp(`^https://([^/?#]+)/(${VIDEO_ID})/([^?#]+)`);

/** A host inside an address, with its slash. Each character is read once: a longer one is never begun in its middle */
const INNER_HOST = /(?<![a-z0-9.-])[a-z0-9.-]+(?=(?::\d*)?[/\\])/gi;
/** An address with more of ours inside it is not read, and not shown */
const MAX_INNER = 10;

/** The addresses of ours inside an address, decoded, with the scheme or without. Null: too many, or too often encoded. */
function innerAddresses(address: string, isOurs: (host: string) => boolean): string[] | null {
	const plain = plainText(address);
	if (plain === null) return null;
	const start = /^\s*(?:https?:)?[/\\]*[^/\\?#]*/i.exec(plain)![0].length;
	const inner: string[] = [];
	for (const { 0: host, index } of plain.matchAll(INNER_HOST)) {
		if (index < start || !isOurs(host.toLowerCase().replace(/\.$/, ''))) continue;
		if (inner.length === MAX_INNER) return null;
		const end = plain.slice(index).search(/[\s&#]/);
		inner.push(`https://${end < 0 ? plain.slice(index) : plain.slice(index, index + end)}`);
	}
	return inner;
}

/** An address of ours in the one form that the patterns here know, for however a browser would also read it. Any other stays. */
function asWritten(value: string, hosts: readonly string[]): string {
	if (!/^\s*(?:https?:|[/\\]{2})/i.test(value)) return value;
	const address = hostAndPath(value);
	if (!address || !hosts.includes(address.host)) return value;
	const rest = value.search(/[?#]/);
	// Bunny's token stands before the path, with slashes of its own
	const path = address.path.replace(/^\/bcdn_token=[^/]*(?=\/)/, '');
	return `https://${address.host}${plainText(path) ?? path}${rest < 0 ? '' : value.slice(rest)}`;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Node = { [key: string]: Json };
/** An object, or a list of addresses by position */
type Holder = Node | Json[];

export interface BlurGuardEnv {
	videos?: R2Bucket;
	SEARCH_DB?: D1Database;
	MEDIA?: R2Bucket;
	MEDIA_PUBLIC_HOST?: string;
	bunny_hostname?: string;
	BUNNY_LEGACY_HOSTNAME?: string;
}

/** What plays of an id's video (`wait`: also when that can't be read), or that it is no video's id. */
type Known = BlurPlay | 'no_video';

/** Records read per answer for what the index does not have (private videos in Studio); the rest names no file */
export const MAX_RECORD_READS = 100;
const READS_AT_ONCE = 20;
/** Playlists and live streams carry covers too: their ids are remembered, so a list of them costs no read each time */
const NO_VIDEO_TTL_MS = 5 * 60 * 1000;
const NO_VIDEO_MAX = 5000;
const noVideo = tenantMap<string, number>();

/**
 * First what this answer's own playback decided, then the index (one query), then the records: of videos the index does
 * not have, or whose index write failed and waits for its repair.
 */
async function playsOf(env: BlurGuardEnv, ids: ReadonlySet<string>, decisions?: BlurDecisions): Promise<Map<string, Known>> {
	const known = new Map<string, Known>();
	const now = Date.now();
	let missing = [...ids].filter((id) => {
		const decided = decisions?.get(id);
		if (decided) {
			known.set(id, decided);
			return false;
		}
		const at = noVideo.get(id);
		if (at === undefined || now - at >= NO_VIDEO_TTL_MS) return true;
		known.set(id, 'no_video');
		return false;
	});
	if (missing.length && env.SEARCH_DB) {
		try {
			const { results } = await env.SEARCH_DB.prepare(
				`SELECT id, json_extract(payload, '$.womenBlur') AS blur FROM ${SEARCH_TABLES.video.base} WHERE id IN (SELECT value FROM json_each(?1))
					AND NOT EXISTS (SELECT 1 FROM ${INDEX_REPAIRS_TABLE} r WHERE r.entity = 'video' AND r.id = ${SEARCH_TABLES.video.base}.id)`,
			).bind(JSON.stringify(missing)).all<{ id: string; blur: string | null }>();
			for (const row of results ?? []) {
				const play = row.blur ? (JSON.parse(row.blur) as BlurSummary).play : ({ play: 'clear' } as const);
				if (play.play === 'clear' || play.play === 'blurred') known.set(row.id, play);
			}
			missing = missing.filter((id) => !known.has(id));
		} catch (error) {
			logger.warn('[BlurGuard] Index not read; the records are', { videos: missing.length, error: error instanceof Error ? error.message : String(error) });
		}
	}
	for (let i = 0; i < missing.length; i += READS_AT_ONCE) {
		await Promise.all(missing.slice(i, i + READS_AT_ONCE).map(async (id, k) => {
			known.set(id, { play: 'wait' });
			if (i + k >= MAX_RECORD_READS || !env.videos) return;
			try {
				const record = await env.videos.get(id);
				if (record) {
					known.set(id, blurPlay((await record.json()) as Parameters<typeof blurPlay>[0]));
					return;
				}
				known.set(id, 'no_video');
				if (noVideo.size >= NO_VIDEO_MAX) noVideo.delete(noVideo.keys().next().value!);
				noVideo.set(id, now);
			} catch (error) {
				logger.warn('[BlurGuard] Record not read; its addresses are left out', { videoId: id, error: error instanceof Error ? error.message : String(error) });
			}
		}));
	}
	return known;
}

/** What an answer may name clear (middleware/blur-guard.ts answerMayNameClear) */
export interface ClearScope {
	ids?: readonly string[];
	ownerId: string | null | undefined;
}

/** What the caller knows already. */
export interface GuardContext {
	clear?: ClearScope;
	decisions?: BlurDecisions;
}

interface Address {
	holder: Holder;
	field: string;
	/** The id the address itself names, else the ids of the object that holds it */
	ids: string[];
	kind: 'picture' | 'stream' | 'file';
	/** A file of a media folder: which one */
	rev?: string;
	/** A file of Bunny's copy, which is the clear version */
	bunny?: boolean;
	file?: string;
	/** It stands in a longer text: this part of it */
	part?: string;
	/** Where that part begins */
	index?: number;
	/** An uploaded picture: its row's key (picture-blur.ts picturePath) */
	upload?: string;
	/** It can't be read */
	unreadable?: boolean;
	/** The ids of the object that holds it */
	of?: string[];
	/** It stands inside another address (`part`), which goes as a whole unless this one may be shown */
	inner?: boolean;
}

const kindOf = (file: string): Address['kind'] => (IMAGE_FILE.test(file) ? 'picture' : STREAM_FILE.test(file) ? 'stream' : 'file');

/** What one address shows; null: no file of a video we can tell. */
function readAddress(holder: Holder, field: string, stored: string, owners: string[], isCoverField: boolean, mediaHost: string | undefined, bunnyHosts: string[]): Address | null {
	// Imported covers may lack the scheme (lib/image-urls.ts adds it after this)
	const url = unsignedBunnyUrl(isCoverField && !/^https?:\/\//.test(stored) ? `https://${stored.replace(/^\/\//, '')}` : stored);
	const own = MEDIA_FILE.exec(url);
	if (own && own[2] !== 'thumbs' && (!own[1] || own[1] === mediaHost)) return { holder, field, ids: [own[2]], kind: kindOf(own[4]), rev: own[3], file: own[4] };
	const bunny = BUNNY_FILE.exec(url);
	return bunny && bunnyHosts.includes(bunny[1]) ? { holder, field, ids: [...owners, bunny[2]], kind: kindOf(bunny[3]), bunny: true, file: bunny[3] } : null;
}

/** The video whose automatic cover an address is: a frame of its own, on the media host or at Bunny. Null: none. */
export async function videoOfFrame(env: BlurGuardEnv, url: string): Promise<string | null> {
	const bunnyHosts = [env.bunny_hostname, env.BUNNY_LEGACY_HOSTNAME].filter((host): host is string => !!host);
	const frame = readAddress([], '', asWritten(url, [...bunnyHosts, ...(env.MEDIA_PUBLIC_HOST ? [env.MEDIA_PUBLIC_HOST] : [])]), [], false, env.MEDIA_PUBLIC_HOST, bunnyHosts);
	const id = frame?.kind === 'picture' ? frame.ids[0]! : null;
	if (!id || !isMediaVideoId(id)) return null;
	return (frame!.bunny && (await bunnyOwnerResolver(env)?.([id]))?.get(id)) || id;
}

/** The address of a rendition's picture as records store it: a private one is signed after this (lib/media/frame-signing.ts). */
const storedFrame = (host: string, access: MediaAccess, id: string, rev: string, file: string): string =>
	`https://${host}/${access === 'priv' ? 'priv/-' : 'pub'}/${id}/${rev}/${file}`;

/** The address to give instead: undefined keeps it, null removes it. */
function replacement(address: Address, id: string, known: Known, host: string | undefined): string | null | undefined {
	if (known === 'no_video' || known.play === 'clear') return undefined;
	if (known.play === 'wait') return null;
	const { rev, access } = known.rendition;
	if (address.rev === rev) return undefined;
	if (!host) return null;
	// A private stream is signed only by the playback answers, after their own check of the viewer
	if (address.kind === 'stream') return access === 'pub' ? `https://${host}/pub/${id}/${rev}/${MEDIA_MASTER}` : null;
	if (address.kind === 'file') return null;
	// The moving preview is made with the women blurred; the signer knows only still pictures of a private folder
	const moving = access === 'pub' && address.file?.endsWith(MEDIA_PREVIEW);
	return storedFrame(host, access, id, rev, moving ? MEDIA_PREVIEW : MEDIA_THUMBNAIL);
}

/** Of these pictures, the ones the scope may name clear, with their rows: in the folder of its video, or uploaded by its owner. */
async function ownUploads(env: BlurGuardEnv, { ids, ownerId }: ClearScope, paths: string[]): Promise<Map<string, PictureBlur | undefined>> {
	try {
		const by = await uploadedBy(env, ownerId, paths);
		const own = paths.filter((path) => by.has(path) || ids?.some((id) => imagePathInRoot(path).startsWith(`/thumbnails/${id}/`) || path.startsWith(`/pub/thumbs/${id}/`)));
		const rows = await readPictures(env, own);
		return new Map(own.map((path) => [path, rows.get(path)]));
	} catch (error) {
		logger.warn('[BlurGuard] Not known whose the pictures are; they are shown as to everyone', { error: error instanceof Error ? error.message : String(error) });
		return new Map();
	}
}

/** The JSON answer with no address of a clear version in it. Any other body is returned unchanged. */
export async function guardAnswerText(text: string, env: BlurGuardEnv, { decisions, clear }: GuardContext = {}): Promise<string> {
	if (!text.trim()) return text;
	// Not JSON after all: this throws, and the answer is withheld
	const body = JSON.parse(text) as Json;
	const bunnyHosts = [env.bunny_hostname, env.BUNNY_LEGACY_HOSTNAME].filter((host): host is string => !!host);
	const named = [env.MEDIA_PUBLIC_HOST, ...bunnyHosts].filter((host): host is string => !!host);
	const addresses: Address[] = [];
	/** What other sites and the apps play from (endpoints/video/publicPlay.ts): told by its three fields, which are always there */
	const playItems: Node[] = [];
	let changed = false;

	const brand = brandOfEnv(env);
	/** A file of a video, or an uploaded picture. */
	const readOne = (holder: Holder, field: string, value: string, owners: string[], isCoverField: boolean): Address | null => {
		const address = readAddress(holder, field, asWritten(value, named), owners, isCoverField, env.MEDIA_PUBLIC_HOST, bunnyHosts);
		if (address) return address;
		const upload = picturePath(value, brand, env.MEDIA_PUBLIC_HOST);
		return upload ? { holder, field, ids: [], kind: 'picture', upload } : null;
	};
	const ours = new Map<string, boolean>();
	const isOurs = (host: string): boolean => {
		let is = ours.get(host);
		if (is === undefined) ours.set(host, (is = named.includes(host) || isBrandImageHost(brand, host)));
		return is;
	};
	const readInner = (holder: Holder, field: string, part: string, index = 0): void => {
		const inner = innerAddresses(part, isOurs);
		if (!inner) addresses.push({ holder, field, ids: [], kind: 'picture', unreadable: true, part, index, inner: true });
		for (const one of inner ?? []) {
			const inside = readOne(holder, '', one, [], false);
			if (inside) addresses.push({ ...inside, field, part, index, inner: true });
		}
	};
	const read = (holder: Holder, field: string, value: string, owners: string[], isCoverField: boolean): void => {
		if (!value) return;
		const address = readOne(holder, field, value, owners, isCoverField);
		// An older import names its picture without the scheme, by a title with spaces
		if (address && (isCoverField || address.upload || !/\s/.test(value)) && !/^https?:\S*\s/i.test(value)) {
			addresses.push({ ...address, of: owners });
			readInner(holder, field, value);
		}
		else for (const { part, index } of addressesIn(value)) {
			const inside = readOne(holder, '', part, [], false);
			if (inside) addresses.push({ ...inside, field, part, index });
			readInner(holder, field, part, index);
		}
	};
	const walk = (node: Json, owners: string[] = [], inMap = false): void => {
		if (Array.isArray(node)) {
			node.forEach((item, i) => (typeof item === 'string' ? read(node, String(i), item, [], false) : walk(item)));
			return;
		}
		if (!node || typeof node !== 'object') return;
		if (!inMap) owners = [node.videoId, node.id].filter((id): id is string => typeof id === 'string' && isMediaVideoId(id));
		if ('mp4' in node && 'hls' in node && 'poster' in node) playItems.push(node);
		// Index-only (search/documents.ts)
		if ('womenBlur' in node) {
			delete node.womenBlur;
			changed = true;
		}
		for (const [field, value] of Object.entries(node)) {
			if (EDITOR_FIELDS.has(field)) continue;
			if (typeof value === 'string') read(node, field, value, owners, inMap || COVER_FIELDS.has(field));
			else walk(value, field === COVER_MAP_FIELD ? owners : [], field === COVER_MAP_FIELD);
		}
	};
	walk(body);
	if (!addresses.length) return changed ? JSON.stringify(body) : text;

	// A new video's copy at Bunny lies under Bunny's own id (lib/media/refs.ts)
	const guids = [...new Set(addresses.filter((a) => a.bunny).map((a) => a.ids[a.ids.length - 1]))];
	const ownerOf = guids.length ? await bunnyOwnerResolver(env)?.(guids) : undefined;
	for (const address of addresses) if (address.bunny) address.ids = address.ids.map((id) => ownerOf?.get(id) ?? id);

	const uploads = [...new Set(addresses.flatMap((a) => a.upload ?? []))];
	const [known, shown, own] = await Promise.all([playsOf(env, new Set(addresses.flatMap((a) => a.ids)), decisions), shownPictures(env, uploads), clear ? ownUploads(env, clear, uploads) : undefined]);
	const shortened = new Set<Json[]>();
	const texts = new Map<Holder, Map<string, { was: string; parts: Map<number, { part: string; to: string }> }>>();
	for (const address of addresses) {
		const id = address.ids.find((one) => known.get(one) !== 'no_video') ?? address.ids[0];
		if (clear && address.part === undefined) {
			const named = clear.ids;
			if (address.upload === undefined && named && address.ids.some((one) => named.includes(one))) continue;
			if (address.upload && own!.has(address.upload) && (!named || address.of?.some((one) => named.includes(one)))) {
				const url = await clearAddress(env, own!.get(address.upload));
				if (url) {
					(address.holder as Node)[address.field] = url;
					changed = true;
				}
				continue;
			}
		}
		let next: string | null;
		if (address.upload) {
			const picture = shown.get(address.upload);
			if (!picture) continue;
			next = 'url' in picture ? picture.url : await greyUrl(env).then((url) => url && `${url}?p=${picture.hidden}`);
		// A copy of no video we know, or whose owner could not be read: it may be the clear one of a video that is blurred
		} else if (address.bunny && address.ids.every((one) => known.get(one) === 'no_video')) next = null;
		else if (!address.unreadable) {
			const to = replacement(address, id!, known.get(id!) ?? { play: 'wait' }, env.MEDIA_PUBLIC_HOST);
			if (to === undefined) continue;
			next = to;
		} else next = null;
		// What stands around it may make a request of it
		if (address.inner) next = await greyUrl(env);
		changed = true;
		const holder = address.holder as Node;
		if (address.part !== undefined) {
			const fields = texts.get(address.holder) ?? new Map();
			texts.set(address.holder, fields);
			const text = fields.get(address.field) ?? { was: holder[address.field] as string, parts: new Map() };
			fields.set(address.field, text);
			// One address, and another inside it: the first answer stands
			if (!text.parts.has(address.index!)) text.parts.set(address.index!, { part: address.part, to: next ?? '' });
		}
		else if (next !== null) {
			holder[address.field] = next;
			// The player is told what is blurred, as by the playback answers
			const one = id === undefined ? undefined : known.get(id);
			const view = address.field === 'playUrl' && one && one !== 'no_video' ? blurView(one) : undefined;
			if (view) holder.blur = { ...view };
		}
		else if (Array.isArray(address.holder)) {
			holder[address.field] = null;
			shortened.add(address.holder);
		} else delete holder[address.field];
	}
	for (const [holder, fields] of texts) {
		for (const [field, { was, parts }] of fields) {
			// The whole value was an address, and went
			if ((holder as Node)[field] !== was) continue;
			let end = 0;
			const pieces: string[] = [];
			for (const [index, { part, to }] of [...parts].sort(([a], [b]) => a - b)) {
				pieces.push(was.slice(end, index), to);
				end = index + part.length;
			}
			(holder as Node)[field] = pieces.join('') + was.slice(end);
		}
	}
	// It promises null for what is not there. Apps read an `mp4` without its `url` as a file with an empty address
	for (const item of playItems) {
		item.poster ??= null;
		item.hls ??= null;
		if (!(item.mp4 as Node | null)?.url) item.mp4 = null;
	}
	for (const list of shortened) list.splice(0, list.length, ...list.filter((item) => item !== null));
	return changed ? JSON.stringify(body) : text;
}

/** Texts that leave the site by another way than an answer (a feed, a webhook, a social post), read like one while the switch is on. */
export async function guardTexts<T extends object>(env: BlurGuardEnv, texts: T): Promise<T> {
	return (await blurWomenOn(env)) ? (JSON.parse(await guardAnswerText(JSON.stringify(texts), env)) as T) : texts;
}

/**
 * Is this the cover viewers are shown instead of the stored one? An app that saves a video sends back the
 * address it was given: that is no new cover, and must not replace the creator's.
 */
export function isStandInCover(host: string | undefined, video: Parameters<typeof blurPlay>[0], url: string): boolean {
	const known = blurPlay(video);
	const named = MEDIA_FILE.exec(url);
	if (!named || named[2] !== video.id) return false;
	const shown = replacement({ holder: {}, field: '', ids: [], kind: 'picture' }, named[2], known, host);
	return !!shown && MEDIA_FILE.exec(shown)?.slice(3).join('/') === named.slice(3).join('/');
}

/** For tests */
export function forgetNoVideo(): void {
	noVideo.clear();
}
