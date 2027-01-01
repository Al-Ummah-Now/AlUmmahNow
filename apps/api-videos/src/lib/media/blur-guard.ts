/**
 * Covers while women are blurred (docs/features/blur-women.md §Covers). A cover is stored in many places
 * (the record, lists, the search index, playlists), and its address shows the folder of the clear version.
 * So no list is changed: every JSON answer passes here once, and a cover of a video whose clear version may
 * not be shown becomes the cover of the version that plays.
 *
 * Every doubt removes the cover, never shows it: no record of a check, a cover from another encode, a
 * lookup that failed. A picture the creator uploaded is not checked yet, so the video's own frame stands in
 * for it, also on a video without women.
 */
import { blurSummary, INDEX_REPAIRS_TABLE, isMediaVideoId, MEDIA_PREVIEW, MEDIA_THUMBNAIL, SEARCH_TABLES, tenantMap, type BlurSummary, type MediaAccess, type WomenBlur } from '@al-ummah/shared-types';
import { unsignedBunnyUrl, VIDEO_ID } from '../bunny-signing';
import { logger } from '../logger';
import type { BlurDecisions } from './blur-decisions';

/** Fields that hold a picture of the object's video: the two URL signers' list */
const COVER_FIELDS = new Set(['thumbnailUrl', 'thumbnail', 'previewUrl', 'poster', 'videoThumbnail']);
const COVER_MAP_FIELD = 'thumbnailSizes';
/** Frames to choose a cover from: videoFetch gives them only to those who edit the video */
const EDITOR_FIELDS = new Set(['thumbnailChoices']);
const IMAGE_FILE = /\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i;
/** `<pub|priv/token>/<videoId>/<rev>/<file>` on the media host */
const MEDIA_FILE = /^https?:\/\/[^/?#]+\/(?:pub|priv\/[^/?#]+)\/([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/([^?#]+)/;
/** An uploaded cover (lib/thumbnail/store.ts): `pub/thumbs/<videoId>/` on the media host, `thumbnails/<videoId>/` on the image host */
const UPLOADED_COVER = /^https?:\/\/[^/?#]+\/(?:pub\/thumbs|thumbnails)\/([A-Za-z0-9_-]{1,64})\//;
const BUNNY_FILE = new RegExp(`^https://([^/?#]+)/(${VIDEO_ID})/([^?#]+)`);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Node = { [key: string]: Json };

export interface BlurGuardEnv {
	videos?: R2Bucket;
	SEARCH_DB?: D1Database;
	MEDIA_PUBLIC_HOST?: string;
	bunny_hostname?: string;
	BUNNY_LEGACY_HOSTNAME?: string;
}

/**
 * What is known of an id: the version to show, `wait` (show nothing), or that it is no video's id.
 * `blurredRevs`: the video's blurred folders, when its record was read and the clear version plays. An answer
 * kept from before the check ended still names one, and there is nothing to hide in it.
 */
type Known = (BlurSummary & { blurredRevs?: string[] }) | 'wait' | 'no_video';

function fromRecord(record: Parameters<typeof blurSummary>[0]): Known {
	const summary = blurSummary(record);
	if (summary?.play.play !== 'clear') return summary ?? 'wait';
	const { veil, blurred } = record.womenBlur as Partial<WomenBlur>;
	return { ...summary, blurredRevs: [veil?.rev, blurred?.rev].filter((rev): rev is string => !!rev && rev !== summary.of) };
}

/** Records read per answer for what the index does not have (private videos in Studio); the rest shows no cover */
export const MAX_RECORD_READS = 100;
const READS_AT_ONCE = 20;
/** Playlists and live streams carry covers too: their ids are remembered, so a list of them costs no read each time */
const NO_VIDEO_TTL_MS = 5 * 60 * 1000;
const NO_VIDEO_MAX = 5000;
const noVideo = tenantMap<string, number>();

/** Does the index speak of the version this address names? One it does not know is newer or older than the index. */
const speaksOf = (known: BlurSummary, rev: string): boolean => rev === known.of || ('rendition' in known.play && known.play.rendition.rev === rev);

/**
 * `named`: each id with the versions its addresses name. First what this answer's own playback decided, then the
 * index (one query), then the records: of videos the index does not have, has no note about, or whose note is
 * about other versions than the address names, or whose index write failed and waits for its repair.
 */
async function summariesOf(env: BlurGuardEnv, named: ReadonlyMap<string, ReadonlySet<string>>, decisions?: BlurDecisions): Promise<Map<string, Known>> {
	const known = new Map<string, Known>();
	const now = Date.now();
	let missing = [...named.keys()].filter((id) => {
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
				const noted = row.blur ? (JSON.parse(row.blur) as BlurSummary) : null;
				if (noted && [...(named.get(row.id) ?? [])].every((rev) => speaksOf(noted, rev))) known.set(row.id, noted);
			}
			missing = missing.filter((id) => !known.has(id));
		} catch (error) {
			logger.warn('[BlurGuard] Index not read; the records are', { videos: missing.length, error: error instanceof Error ? error.message : String(error) });
		}
	}
	for (let i = 0; i < missing.length; i += READS_AT_ONCE) {
		await Promise.all(missing.slice(i, i + READS_AT_ONCE).map(async (id, k) => {
			known.set(id, 'wait');
			if (i + k >= MAX_RECORD_READS || !env.videos) return;
			try {
				const record = await env.videos.get(id);
				if (record) {
					known.set(id, fromRecord((await record.json()) as Parameters<typeof blurSummary>[0]));
					return;
				}
				known.set(id, 'no_video');
				if (noVideo.size >= NO_VIDEO_MAX) noVideo.delete(noVideo.keys().next().value!);
				noVideo.set(id, now);
			} catch (error) {
				logger.warn('[BlurGuard] Record not read; its cover is left out', { videoId: id, error: error instanceof Error ? error.message : String(error) });
			}
		}));
	}
	return known;
}

/** Each id with the versions the addresses name that may be its own. */
function namedBy(addresses: readonly { ids: string[]; rev?: string }[]): Map<string, Set<string>> {
	const named = new Map<string, Set<string>>();
	for (const { ids, rev } of addresses) {
		for (const id of ids) {
			const revs = named.get(id) ?? new Set();
			if (rev) revs.add(rev);
			named.set(id, revs);
		}
	}
	return named;
}

/** What the caller knows already, and how to find the video behind Bunny's ids. */
export interface GuardContext {
	decisions?: BlurDecisions;
	resolveOwners?: (guids: string[]) => Promise<ReadonlyMap<string, string>>;
}

interface Cover {
	holder: Node;
	field: string;
	/** The id the address itself names, else the ids of the object that holds it */
	ids: string[];
	/** A file of a media folder: which one */
	rev?: string;
	/** A frame Bunny made of the clear version */
	bunny?: boolean;
	file?: string;
}

/** What one address shows; null: not a picture of a video we can tell. */
function readCover(holder: Node, field: string, stored: string, owners: string[], isCoverField: boolean, bunnyHosts: string[]): Cover | null {
	// Imported covers may lack the scheme (lib/image-urls.ts adds it after this)
	const url = unsignedBunnyUrl(/^https?:\/\//.test(stored) ? stored : `https://${stored.replace(/^\/\//, '')}`);
	const own = MEDIA_FILE.exec(url);
	if (own && own[1] !== 'thumbs') return IMAGE_FILE.test(own[3]) ? { holder, field, ids: [own[1]], rev: own[2], file: own[3] } : null;
	const uploaded = UPLOADED_COVER.exec(url);
	if (uploaded) return { holder, field, ids: [uploaded[1]] };
	const bunny = BUNNY_FILE.exec(url);
	if (bunny && bunnyHosts.includes(bunny[1])) return IMAGE_FILE.test(bunny[3]) ? { holder, field, ids: [...owners, bunny[2]], bunny: true, file: bunny[3] } : null;
	// An imported cover names no video; only the object that holds it tells whose it is
	return isCoverField && owners.length ? { holder, field, ids: owners } : null;
}

/** The address of a rendition's picture as records store it: a private one is signed after this (lib/media/frame-signing.ts). */
const storedFrame = (host: string, access: MediaAccess, id: string, rev: string, file: string): string =>
	`https://${host}/${access === 'priv' ? 'priv/-' : 'pub'}/${id}/${rev}/${file}`;

/** The cover to show instead: undefined keeps it, null removes it. */
function replacement(cover: Cover, id: string, known: Known, host: string | undefined): string | null | undefined {
	if (known === 'no_video') return cover.rev ? null : undefined;
	if (known === 'wait' || known.play.play === 'wait') return null;
	const { play } = known;
	if (play.play === 'clear') {
		if (cover.bunny || cover.rev === known.of || (cover.rev && known.blurredRevs?.includes(cover.rev))) return undefined;
		// No woman is in this version: its own frame may stand in for a picture nobody checked
		return host ? storedFrame(host, known.access, id, known.of, MEDIA_THUMBNAIL) : null;
	}
	const { rev, access } = play.rendition;
	if (cover.rev === rev) return undefined;
	// The moving preview is made with the women blurred; the signer knows only still pictures of a private folder
	const moving = play.play === 'blurred' && access === 'pub' && cover.file?.endsWith(MEDIA_PREVIEW);
	return host ? storedFrame(host, access, id, rev, moving ? MEDIA_PREVIEW : MEDIA_THUMBNAIL) : null;
}

/** The JSON answer with no clear cover in it. Any other body is returned unchanged. */
export async function guardAnswerText(text: string, env: BlurGuardEnv, { decisions, resolveOwners }: GuardContext = {}): Promise<string> {
	if (!text.trim()) return text;
	// Not JSON after all: this throws, and the answer is withheld
	const body = JSON.parse(text) as Json;
	const bunnyHosts = [env.bunny_hostname, env.BUNNY_LEGACY_HOSTNAME].filter((host): host is string => !!host);
	const covers: Cover[] = [];
	let changed = false;

	const walk = (node: Json, owners: string[] = [], inMap = false): void => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (!node || typeof node !== 'object') return;
		if (!inMap) owners = [node.videoId, node.id].filter((id): id is string => typeof id === 'string' && isMediaVideoId(id));
		// Index-only (search/documents.ts)
		if ('womenBlur' in node) {
			delete node.womenBlur;
			changed = true;
		}
		for (const [field, value] of Object.entries(node)) {
			if (EDITOR_FIELDS.has(field)) continue;
			if (typeof value === 'string') {
				const isCoverField = inMap || COVER_FIELDS.has(field);
				const cover = value && (isCoverField || value.startsWith('http')) ? readCover(node, field, value, owners, isCoverField, bunnyHosts) : null;
				if (cover) covers.push(cover);
			} else if (field === COVER_MAP_FIELD) walk(value, owners, true);
			else walk(value);
		}
	};
	walk(body);
	if (!covers.length) return changed ? JSON.stringify(body) : text;

	// A new video's copy at Bunny lies under Bunny's own id (lib/media/refs.ts)
	const guids = [...new Set(covers.filter((c) => c.bunny).map((c) => c.ids[c.ids.length - 1]))];
	const ownerOf: ReadonlyMap<string, string> = guids.length && resolveOwners ? await resolveOwners(guids).catch(() => new Map<string, string>()) : new Map<string, string>();
	for (const cover of covers) if (cover.bunny) cover.ids = cover.ids.map((id) => ownerOf.get(id) ?? id);

	const known = await summariesOf(env, namedBy(covers), decisions);
	for (const cover of covers) {
		const id = cover.ids.find((one) => known.get(one) !== 'no_video');
		const next = id ? replacement(cover, id, known.get(id) ?? 'wait', env.MEDIA_PUBLIC_HOST) : cover.rev || cover.bunny ? null : undefined;
		if (next === undefined) continue;
		changed = true;
		if (next === null) delete cover.holder[cover.field];
		else cover.holder[cover.field] = next;
	}
	return changed ? JSON.stringify(body) : text;
}

/**
 * Is this the cover viewers are shown instead of the stored one? An app that saves a video sends back the
 * address it was given: that is no new cover, and must not replace the creator's.
 */
export function isStandInCover(host: string | undefined, video: Parameters<typeof blurSummary>[0], url: string): boolean {
	const known = blurSummary(video);
	const named = MEDIA_FILE.exec(url);
	if (!known || !named || named[1] !== video.id) return false;
	const shown = replacement({ holder: {}, field: '', ids: [] }, named[1], known, host);
	return !!shown && MEDIA_FILE.exec(shown)?.slice(2).join('/') === named.slice(2).join('/');
}

/** For tests */
export function forgetNoVideo(): void {
	noVideo.clear();
}
