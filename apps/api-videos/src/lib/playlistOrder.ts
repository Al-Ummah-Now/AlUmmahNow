/**
 * Playlist order (manual, or automatic by a field and direction; shared-types
 * playlist-bulk.ts). The server applies it everywhere a playlist's videos are
 * listed, so every client sees one order and pages cut after sorting.
 *
 * The order is also materialized into the stored `videos` array: every write
 * re-sorts it, and reads re-sort from fresh video data (views change) at most
 * once per ORDER_REFRESH_MS, writing the order back after the response with
 * `orderRefreshedAt` (one conditional write, dropped when another got there first).
 * That re-sort reads the index (title, dates, views, duration in one query), not every record.
 * Between refreshes every reader uses the stored, already sorted order, so
 * an anonymous read never loads the whole playlist and pages stay stable.
 */
import { playlistSortOf, sortPlaylistVideoIds, type PlaylistSort, type PlaylistSortVideo } from '@al-ummah/shared-types';
import R2Repository from './r2Repo';
import { logger } from './logger';
import { playlistVideoRows, type PlaylistVideoRow } from './search/ownership';
import type { PlaylistType, VideoType } from './playlists';

/** How long a stored automatic order is used before a read re-sorts it. */
export const ORDER_REFRESH_MS = 10 * 60 * 1000;

/**
 * The sort rules' version. A stored automatic order made with older rules
 * is stale at once, so the next read re-sorts it (2: titles read number
 * words, «المجلس الثاني» before «المجلس العاشر», 2026-12-16).
 */
export const ORDER_VERSION = 2;

/** Marks a playlist's stored automatic order as sorted now, with today's rules. */
export function markOrderRefreshed(playlist: { orderRefreshedAt?: string; orderVersion?: number }, at = new Date().toISOString()): void {
	playlist.orderRefreshedAt = at;
	playlist.orderVersion = ORDER_VERSION;
}

/** Object reads run at once. */
const READ_CONCURRENCY = 25;

/** Loads the given videos (missing or unreadable ones are absent from the map). */
export async function loadPlaylistVideos(env: { videos: R2Bucket }, ids: readonly string[]): Promise<Map<string, VideoType>> {
	const repo = new R2Repository<VideoType>(env.videos);
	const map = new Map<string, VideoType>();
	for (let i = 0; i < ids.length; i += READ_CONCURRENCY) {
		const batch = ids.slice(i, i + READ_CONCURRENCY);
		const loaded = await Promise.all(batch.map((id) => repo.getObject(id).catch(() => null)));
		batch.forEach((id, j) => {
			const video = loaded[j];
			if (video) map.set(id, video);
		});
	}
	return map;
}

/** The fields the sort reads; removed videos count as having no values (they sort last). */
export function sortVideoOf(videos: ReadonlyMap<string, VideoType>) {
	return (id: string): PlaylistSortVideo | null => {
		const video = videos.get(id);
		if (!video || video.isDeleted || video.isHidden) return null;
		const extra = video as VideoType & { publishedAt?: string };
		return { title: video.title, publishedAt: extra.publishedAt ?? null, dateCreated: video.dateCreated, views: video.views, duration: video.duration ?? null };
	};
}

/** The playlist's ids in its order, sorted with `sort` (default: its own). */
export function orderOf(playlist: Pick<PlaylistType, 'videos'> & { videoAddedAt?: Record<string, string> }, videos: ReadonlyMap<string, VideoType>, sort: PlaylistSort): string[] {
	return sortPlaylistVideoIds(playlist.videos || [], sort, sortVideoOf(videos), playlist.videoAddedAt ?? {});
}

/** Whether an automatic order is due for a re-sort from fresh video data. */
export function isOrderStale(playlist: { orderRefreshedAt?: string; orderVersion?: number }, now = Date.now()): boolean {
	if ((playlist.orderVersion ?? 1) < ORDER_VERSION) return true;
	const at = playlist.orderRefreshedAt ? Date.parse(playlist.orderRefreshedAt) : NaN;
	return !Number.isFinite(at) || now - at >= ORDER_REFRESH_MS;
}

const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** A playlist's order for one request, and what was read to work it out. */
export interface OrderedPlaylist {
	ids: string[];
	sort: PlaylistSort;
	/** Records read because the index has no row for them (none for a stored order) */
	videos: Map<string, VideoType>;
	/** The index's rows, when they were read */
	rows?: ReadonlyMap<string, PlaylistVideoRow>;
	/** What each video was sorted by, when this read sorted: the order is then stored (refreshStoredOrder) */
	sortedBy?: (id: string) => PlaylistSortVideo | null;
}

/**
 * The playlist's ids in order. A stale automatic order is sorted from the index;
 * only a video without a usable row there is read.
 */
export async function orderedPlaylist(env: { videos: R2Bucket; SEARCH_DB?: unknown }, playlist: PlaylistType, now = Date.now()): Promise<OrderedPlaylist> {
	const sort = playlistSortOf(playlist);
	const stored = playlist.videos || [];
	// Manual, or an automatic order sorted recently: the stored order is it
	if (sort.sortMode !== 'auto' || !isOrderStale(playlist, now) || !stored.length) return { ids: [...stored], videos: new Map(), sort };
	const rows = await playlistVideoRows(env as never, stored);
	const videos = await loadPlaylistVideos(env, stored.filter((id) => !rows.has(id)));
	const ofRecord = sortVideoOf(videos);
	const sortedBy = (id: string) => rows.get(id)?.sort ?? ofRecord(id);
	return {
		ids: sortPlaylistVideoIds(stored, sort, sortedBy, (playlist as { videoAddedAt?: Record<string, string> }).videoAddedAt ?? {}),
		videos,
		sort,
		rows,
		// Nothing could be read: that order is no order to store
		...(rows.size || videos.size ? { sortedBy } : {}),
	};
}

/**
 * Writes the automatic order into the stored `videos` when it changed (a
 * conditional write re-sorting the fresh record; a concurrent add keeps its
 * id). No-op for manual playlists. Returns the stored order.
 */
export async function persistAutoOrder(env: { playlists: R2Bucket; videos: R2Bucket }, playlistId: string, known?: Map<string, VideoType>): Promise<string[] | null> {
	const repo = new R2Repository<PlaylistType>(env.playlists);
	const current = await repo.getObject(playlistId);
	if (!current || playlistSortOf(current).sortMode !== 'auto') return current ? current.videos || [] : null;
	const videos = known ?? new Map();
	const missing = (current.videos || []).filter((id) => !videos.has(id));
	if (missing.length) for (const [id, video] of await loadPlaylistVideos(env, missing)) videos.set(id, video);
	const stored = await repo.updateObject(playlistId, (fresh) => {
		const sort = playlistSortOf(fresh);
		if (sort.sortMode !== 'auto') return false;
		const next = orderOf(fresh, videos, sort);
		// Unchanged and refreshed recently: nothing to write
		if (sameOrder(next, fresh.videos || []) && !isOrderStale(fresh)) return false;
		fresh.videos = next;
		markOrderRefreshed(fresh);
		return true;
	});
	return stored ? stored.videos || [] : null;
}

/**
 * After a read sorted from fresh data: store the order in the background. Every reader of a stale order
 * comes here at once, so it is one conditional write: dropped when another reader has already stored the
 * order or anyone changed the playlist meanwhile (an add or edit sorts it itself).
 */
export function refreshStoredOrder(
	env: { playlists: R2Bucket },
	playlist: PlaylistType,
	ordered: OrderedPlaylist,
	waitUntil: ((p: Promise<unknown>) => void) | null,
): void {
	// Only after a read that re-sorted (stale order): store it and the refresh time
	const { sortedBy } = ordered;
	if (!sortedBy) return;
	const sorted = new Set(ordered.ids);
	const task = new R2Repository<PlaylistType>(env.playlists).refreshObject(playlist.id, (fresh) => {
		const sort = playlistSortOf(fresh);
		if (sort.sortMode !== 'auto' || !isOrderStale(fresh)) return false;
		// A video this read did not load: whoever added it stores the order
		if ((fresh.videos || []).some((id) => !sorted.has(id))) return false;
		fresh.videos = sortPlaylistVideoIds(fresh.videos || [], sort, sortedBy, (fresh as { videoAddedAt?: Record<string, string> }).videoAddedAt ?? {});
		markOrderRefreshed(fresh);
		return true;
	}).catch((error) => {
		logger.warn('[PlaylistOrder] Could not store the refreshed order', { playlistId: playlist.id, error: error instanceof Error ? error.message : String(error) });
	});
	if (waitUntil) waitUntil(task);
}
