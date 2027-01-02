/**
 * The items of a playlist's page (GET /api/playlists/:id?includeVideos=true), kept between requests. Each is made from
 * the video's whole record, one R2 object, and a Worker has six connections: a playlist of 110 videos waited about 8 s
 * (production 2027-01-02). What was made is kept in one object per playlist, shared by every location, so a request
 * reads that object, the visibility marks and the index, and only the videos that changed.
 *
 * A kept item is used only while its visibility mark and its version in the index are the ones it was kept with (the
 * rule of lib/videoCards.ts): private, unlisted, deleted, hidden, held, scheduled and processing videos drop out with
 * the write that makes them so, and an edit, an age limit, a comment or a new rendition is a new version. Everything
 * else is read. Views count up without a new version, so the index's own count is taken when it is higher. Whether a
 * category is for kids is a setting of the site, not of the record: an item made under another answer is made again.
 *
 * Only what everyone may see is kept, and only for playlists that open by their link. An item holds what the page shows
 * of the video, likes and published comments included, so an object goes once its oldest item is KEPT_MS old
 * (sweepPlaylistItems), and the erasure of an account drops everything (dropPlaylistItems).
 */
import { hasKidsProtections, isMarkedForKids, r2Version } from '@al-ummah/shared-types';
import { logger } from './logger';
import { isSystemPlaylist } from './library';
import type { ProviderVideo } from './media/providers';
import { canOpenPlaylist, type PlaylistType, type VideoType } from './playlists';
import R2Repository from './r2Repo';
import { readVisibilityEpochs } from './ranking/homeCache';
import { playlistVideoRows, type PlaylistVideoRow } from './search/ownership';
import type { transformVideoToView } from './transformations';
import { isVideoPubliclyVisible } from './visibility';

export const PLAYLIST_ITEMS_PREFIX = 'playlist-items/v1/';
/** Written by each erasure before it drops the items; its time is all it says */
export const PLAYLIST_ITEMS_ERASED_KEY = 'playlist-items/erased';
/** How far a Worker's clock and R2's may be apart */
const CLOCKS_MS = 60_000;
/** How long an item is kept. Mark and version decide whether it may be used; this bounds what a lost index write can do. */
const KEPT_MS = 24 * 60 * 60 * 1000;
/** A longer item (thousands of likes) is made from its record each time, so the object stays small enough to read at once. */
const MAX_ITEM_BYTES = 32 * 1024;
/** What one object holds at most, in bytes: about 200 items of the usual size. From the first video that no longer fits on, each is read every time. */
export const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

export interface PlaylistItem {
	view: ReturnType<typeof transformVideoToView>;
	/** What the choice of its source needs (lib/media/playback.ts) */
	video: ProviderVideo;
	/** From an earlier request */
	kept?: true;
}

interface Kept {
	/** R2 `uploaded` time of the record it was made from */
	version: number;
	/** The video's visibility mark, read before that record */
	epoch: string;
	at: number;
	/** Whether the kids protections applied to it, where the site's rules decide that and not a mark on the video */
	kids?: boolean;
	item: PlaylistItem;
}

export interface PlaylistItemsEnv {
	videos: R2Bucket;
	global_settings?: R2Bucket;
	SEARCH_DB?: unknown;
}

/** Arabic takes two bytes a letter */
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const keyOf = (playlistId: string) => `${PLAYLIST_ITEMS_PREFIX}${encodeURIComponent(playlistId)}.json`;

async function readKept(settings: R2Bucket, playlistId: string): Promise<Record<string, Kept>> {
	try {
		const object = await settings.get(keyOf(playlistId));
		return object ? await object.json<Record<string, Kept>>() : {};
	} catch (error) {
		logger.warn('[PlaylistItems] Kept items cannot be read; the videos are', { playlistId, error: error instanceof Error ? error.message : String(error) });
		return {};
	}
}

/** What the site's rules say now of a video without a mark of its own; undefined for a marked one, which they don't change. */
const kidsByRules = (video: VideoType): boolean | undefined => (isMarkedForKids(video as never) ? undefined : hasKidsProtections(video as never));
const sameKidsRules = ({ kids, item }: Kept): boolean => kids === undefined || kids === hasKidsProtections({ category: item.view.category });

function withViews(item: PlaylistItem, views: number): PlaylistItem {
	return views > (Number(item.view.views) || 0) ? { ...item, view: { ...item.view, views } } : item;
}

/** Stores the items that fit, in the playlist's order, unless that is what is stored. */
async function keepItems(settings: R2Bucket, playlistId: string, before: Record<string, Kept>, items: readonly (readonly [string, Kept])[]): Promise<void> {
	const after: Record<string, Kept> = {};
	let bytes = 0;
	let oldest = Infinity;
	let changed = false;
	for (const [id, kept] of items) {
		bytes += bytesOf(kept);
		if (bytes > MAX_PLAYLIST_BYTES) break;
		after[id] = kept;
		oldest = Math.min(oldest, kept.at);
		changed ||= kept !== before[id];
	}
	// Also when something has to go. With nothing to keep, the marks may just not be readable now: then the sweep removes it.
	const same = !changed && Object.keys(before).length === Object.keys(after).length;
	if (same || oldest === Infinity) return;
	const key = keyOf(playlistId);
	await settings.put(key, JSON.stringify(after), { httpMetadata: { contentType: 'application/json' }, customMetadata: { oldest: String(oldest) } });
	// An erasure that ran meanwhile may have dropped the object before this write brought it back. One that starts after
	// this look finds it. Should this not be reached, the sweep does the same.
	if (madeBefore(oldest, await erasedAt(settings))) await settings.delete(key);
}

/** When an account was last erased, 0 for never. */
const erasedAt = async (settings: R2Bucket): Promise<number> => (await settings.head(PLAYLIST_ITEMS_ERASED_KEY))?.uploaded.getTime() ?? 0;
const madeBefore = (at: number, erased: number): boolean => at <= erased + CLOCKS_MS && erased > 0;

/**
 * The items of `ids` in order, without the videos this viewer does not see. `rows` and `known`: index rows and records
 * the request has read already (lib/playlistOrder.ts). Throws when a record cannot be read.
 */
export async function playlistItems(
	env: PlaylistItemsEnv,
	playlist: PlaylistType,
	ids: readonly string[],
	options: {
		rows?: ReadonlyMap<string, PlaylistVideoRow>;
		known: ReadonlyMap<string, VideoType>;
		sees: (video: never) => Promise<boolean>;
		build: (video: VideoType) => PlaylistItem;
		waitUntil: ((promise: Promise<unknown>) => void) | null;
	},
): Promise<PlaylistItem[]> {
	const { known, sees, build, waitUntil } = options;
	// Who saves what for later, or keeps a list to themselves, is not written down a second time
	// Before anything is read: what an erasure removes from here on may be in what this request makes
	const now = Date.now();
	const settings = env.global_settings && !isSystemPlaylist(playlist) && canOpenPlaylist(playlist) && ids.length ? env.global_settings : null;
	const [epochOf, before, rows] = settings
		? await Promise.all([readVisibilityEpochs(settings), readKept(settings, playlist.id), options.rows ?? playlistVideoRows(env as never, ids)])
		: [() => null, {} as Record<string, Kept>, new Map<string, PlaylistVideoRow>()];
	const repo = new R2Repository<VideoType>(env.videos);
	const fresh = new Map<string, Kept>();
	const items = await Promise.all(ids.map(async (id): Promise<PlaylistItem | null> => {
		const epoch = epochOf(id);
		const row = rows.get(id);
		const was = Object.hasOwn(before, id) ? before[id] : undefined;
		if (was && epoch !== null && was.epoch === epoch && row?.version && row.sort && was.version >= row.version && now - was.at < KEPT_MS && sameKidsRules(was)) {
			fresh.set(id, was);
			return { ...withViews(was.item, row.views), kept: true };
		}
		let version: number | undefined;
		const video = known.get(id) ?? await repo.getObject(id, { onRead: (object) => { version = r2Version(object); } });
		if (!video || !(await sees(video as never))) return null;
		const item = build(video);
		if (epoch !== null && version && isVideoPubliclyVisible(video as never) && bytesOf(item) <= MAX_ITEM_BYTES) {
			fresh.set(id, { version, epoch, at: now, kids: kidsByRules(video), item });
		}
		return item;
	}));
	if (settings) {
		const write = keepItems(settings, playlist.id, before, ids.flatMap((id) => (fresh.has(id) ? [[id, fresh.get(id)!] as const] : []))).catch((error) => {
			logger.warn('[PlaylistItems] Items not kept', { playlistId: playlist.id, error: error instanceof Error ? error.message : String(error) });
		});
		if (waitUntil) waitUntil(write);
		else await write;
	}
	return items.filter((item): item is PlaylistItem => !!item);
}

async function removeKept(settings: R2Bucket, which: (object: R2Object) => boolean): Promise<number> {
	let removed = 0;
	let cursor: string | undefined;
	do {
		const page = await settings.list({ prefix: PLAYLIST_ITEMS_PREFIX, limit: 1000, cursor, include: ['customMetadata'] } as R2ListOptions);
		const keys = page.objects.filter(which).map((object) => object.key);
		if (keys.length) await settings.delete(keys);
		removed += keys.length;
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return removed;
}

/** Hourly: every object whose oldest item is KEPT_MS old, or from before the last erasure. A playlist that is opened makes its items again. */
export async function sweepPlaylistItems(env: { global_settings?: R2Bucket }, now = Date.now()): Promise<number> {
	const settings = env.global_settings;
	if (!settings) return 0;
	const erased = await erasedAt(settings);
	return removeKept(settings, (object) => {
		const oldest = Number(object.customMetadata?.oldest) || 0;
		return now - oldest >= KEPT_MS || madeBefore(oldest, erased);
	});
}

/**
 * An account is erased: its likes and comments leave the kept items too. They are made again from the records, which are
 * without them by now. The mark goes first, for a request that still holds the records of before (keepItems).
 */
export async function dropPlaylistItems(env: { global_settings?: R2Bucket }): Promise<number> {
	if (!env.global_settings) return 0;
	await env.global_settings.put(PLAYLIST_ITEMS_ERASED_KEY, '');
	return removeKept(env.global_settings, () => true);
}
