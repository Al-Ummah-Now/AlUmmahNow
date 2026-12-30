/**
 * Reading a ranked rail (wiki E07 "Discovery ranking"): one keyset seek on
 * discovery_rail_items (rail, scope, position) for the page's ids, then the
 * video objects from R2 (the source of truth: a video made private since the
 * last run is dropped here) with their channel names per language.
 *
 * Pages are full: a few extra positions are read so videos dropped since the
 * run don't leave a page short. The cursor is the last position served
 * ('p:<n>'); the old offset cursors ({ offset } in base64) still work.
 *
 * Returns null when the rails can't be read (SEARCH_DB unbound, the tables not
 * migrated yet, or no run has written the rail): callers fall back to their
 * previous index query.
 */
import { mapVideoReads } from './videoReads';
import { isKidsCategory, type VideoObject } from '@al-ummah/shared-types';
import R2Repository from '../r2Repo';
import { isVideoPubliclyVisible } from '../visibility';
import { withChannelNames } from '../channelNames';
import { logger } from '../logger';
import type { RailId } from './job';
import type { ItemReason, RailLabel, RailMode } from './rank';

export const MAX_RAIL_PAGE = 50;
/** Extra positions read per page to cover videos dropped since the run */
const OVERFETCH = 8;

interface Db {
	prepare(sql: string): { bind(...values: unknown[]): { all<T>(): Promise<{ results?: T[] }>; first<T>(): Promise<T | null> } };
}

export interface RailMeta {
	rail: RailId;
	scope: string;
	mode: RailMode;
	label: RailLabel;
	items: number;
	signalItems: number;
	computedAt: string;
}

type ThumbnailRecord = Pick<VideoObject, 'thumbnailSizes' | 'thumbnailUrl'> & {
	thumbnailCheck?: { outcome?: string; reason?: string; thumbnail?: { width: number; height: number } };
};

/** The size of the selected image, independent of the source video's resolution.
 * A replacement check or a mid-run thumbnail change measured the previous image.
 * Legacy originals often have no measurement.
 */
export function hdThumbnail(video: ThumbnailRecord): boolean | undefined {
	const check = video.thumbnailCheck;
	const checkMeasuresCurrent =
		check?.outcome === 'ok' ||
		check?.outcome === 'flagged' ||
		check?.outcome === 'would_replace' ||
		(check?.outcome === 'skipped' && check.reason !== 'thumbnail changed while the job ran');
	if (check?.thumbnail && checkMeasuresCurrent) {
		const { width, height } = check.thumbnail;
		if (width > 0 && height > 0) return width >= 1280 && height >= 720;
	}
	const sizes = video.thumbnailSizes;
	if (!sizes || !video.thumbnailUrl) return undefined;
	// Some stores point every variant at the same original. Its size is unknown.
	if (sizes.hd === video.thumbnailUrl) return sizes.hd !== sizes.sd ? true : undefined;
	if ([sizes.sd, sizes.mobile, sizes.thumb].includes(video.thumbnailUrl)) return false;
	return undefined;
}

/** One position of a rail as the index has it, before its video is read. */
export interface RailRow {
	position: number;
	video_id: string;
	reason: ItemReason;
	score: number;
	channel_id?: string;
	channel_quality?: number | null;
}

export interface RailEntry {
	/** Featured-only signals. Older rankings and unmeasured artwork may omit either. */
	channelQuality?: number;
	hdThumbnail?: boolean;
	video: VideoObject;
	position: number;
	reason: ItemReason;
	score: number;
}

export interface RailPage {
	meta: RailMeta;
	entries: RailEntry[];
	/** Cursor of the next page, when there is one */
	nextCursor?: string;
	/** With `first`: the positions whose videos were not read (railEntries reads them) */
	unread?: RailRow[];
}

/** Pure: the position a cursor stands after (0 = first page). */
export function decodeRailCursor(cursor: string | null | undefined): number {
	if (!cursor) return 0;
	const keyset = /^p:(\d{1,7})$/.exec(cursor);
	if (keyset) return Number(keyset[1]);
	try {
		// Old offset cursors (lib/sections/sectionIndex.ts): position = offset
		const offset = Number(JSON.parse(atob(cursor))?.offset);
		return Number.isInteger(offset) && offset > 0 ? offset : 0;
	} catch {
		return 0;
	}
}

export const encodeRailCursor = (position: number) => `p:${position}`;

/**
 * Pure: the scope to read for a request: a category wins; `onlyLanguage` is a content-language
 * filter (only that language's videos); `language` is the viewer's language (ranks its videos higher).
 */
export function railScope(options: { category?: string | null; language?: string | null; onlyLanguage?: string | null }): string {
	if (options.category) return `cat:${options.category}`;
	if (options.onlyLanguage === 'ar' || options.onlyLanguage === 'en') return `only:${options.onlyLanguage}`;
	if (options.language === 'ar' || options.language === 'en') return `lang:${options.language}`;
	return '';
}

/** Pure: the scope is a category that is for kids. */
export const isKidsScope = (scope: string) => scope.startsWith('cat:') && isKidsCategory(scope.slice(4));

/** A rail's items after a position; a kids category's only while the video is found suitable (search_videos.kids = 2). */
export const railItemsSql = (kidsOnly: boolean) =>
	kidsOnly
		? `SELECT r.position, r.video_id, r.reason, r.score FROM discovery_rail_items r
		   JOIN search_videos v ON v.id = r.video_id AND v.kids = 2
		   WHERE r.rail = ? AND r.scope = ? AND r.position > ? ORDER BY r.position LIMIT ?`
		: 'SELECT position, video_id, reason, score FROM discovery_rail_items WHERE rail = ? AND scope = ? AND position > ? ORDER BY position LIMIT ?';

async function readMeta(db: Db, rail: RailId, scope: string): Promise<RailMeta | null> {
	const row = await db
		.prepare('SELECT rail, scope, mode, label, items, signal_items, computed_at FROM discovery_rails WHERE rail = ? AND scope = ?')
		.bind(rail, scope)
		.first<{ rail: RailId; scope: string; mode: RailMode; label: RailLabel; items: number; signal_items: number; computed_at: number }>();
	if (!row) return null;
	return {
		rail: row.rail,
		scope: row.scope,
		mode: row.mode,
		label: row.label,
		items: Number(row.items) || 0,
		signalItems: Number(row.signal_items) || 0,
		computedAt: new Date(Number(row.computed_at)).toISOString(),
	};
}

function railEntry(row: RailRow, video: VideoObject, featuredSignals?: boolean): RailEntry {
	return {
		video,
		position: Number(row.position),
		reason: row.reason,
		score: Number(row.score) || 0,
		...(featuredSignals && {
			channelQuality: row.channel_id === video.channelId ? row.channel_quality ?? undefined : undefined,
			hdThumbnail: hdThumbnail(video),
		}),
	};
}

/** The publicly visible videos of these positions, read now, in their order and with the names stored on them. */
export async function railEntries(env: { videos: R2Bucket }, rows: readonly RailRow[], featuredSignals?: boolean): Promise<RailEntry[]> {
	const repo = new R2Repository<VideoObject>(env.videos);
	const objects = await mapVideoReads(rows, (row) => repo.getObject(row.video_id).catch(() => null));
	return rows.flatMap((row, i) => {
		const video = objects[i];
		return video && isVideoPubliclyVisible(video) ? [railEntry(row, video, featuredSignals)] : [];
	});
}

/**
 * One page of a rail. A language scope without rails falls back to the
 * unscoped rail; a category without rails is an empty page.
 */
export async function railPage(
	env: { SEARCH_DB?: unknown; videos: R2Bucket; channels?: R2Bucket },
	options: { rail: RailId; scope: string; limit: number; cursor?: string | null; featuredSignals?: boolean; readVideo?: (id: string) => Promise<VideoObject | null>; onReadFailure?: () => void; /** false: the caller names the videos it shows */ names?: boolean; /** Read only the videos of the first positions and hand back the rest `unread`. Needs `names: false` */ first?: number },
): Promise<RailPage | null> {
	const db = env.SEARCH_DB as Db | undefined;
	if (!db) return null;
	const limit = Math.min(MAX_RAIL_PAGE, Math.max(1, Math.trunc(options.limit) || 12));
	const after = decodeRailCursor(options.cursor);
	let scope = options.scope;
	let meta: RailMeta | null;
	let rows: RailRow[];
	try {
		// A kids category shows only what is found suitable now: an edit after the last run takes a video off at once
		const kidsOnly = isKidsScope(scope);
		const readRows = async (from: string) => (await db
			.prepare(options.featuredSignals
				? `SELECT r.position, r.video_id, r.reason, r.score, v.channel_id, CAST(q.value AS REAL) AS channel_quality
				   FROM discovery_rail_items r
				   ${kidsOnly ? 'JOIN search_videos v ON v.id = r.video_id AND v.kids = 2' : 'LEFT JOIN search_videos v ON v.id = r.video_id'}
				   LEFT JOIN search_meta q ON q.key = 'discovery:channel-quality:' || v.channel_id
				   WHERE r.rail = ? AND r.scope = ? AND r.position > ? ORDER BY r.position LIMIT ?`
				: railItemsSql(kidsOnly))
			.bind(options.rail, from, after, limit + OVERFETCH)
			.all<RailRow>()).results ?? [];
		// The rail and its videos at once. A language without a rail of its own shows everyone's
		const languageOnly = scope.startsWith('lang:');
		const [own, everyones, ownRows] = await Promise.all([
			readMeta(db, options.rail, scope),
			languageOnly ? readMeta(db, options.rail, '') : null,
			readRows(scope),
		]);
		meta = own ?? everyones;
		if (!meta) return null;
		if (!own) scope = '';
		rows = own ? ownRows : await readRows(scope);
	} catch (error) {
		options.onReadFailure?.();
		// Not migrated yet, or D1 unavailable: the caller serves its previous query
		logger.warn('[Discovery] Rail read failed', { rail: options.rail, scope, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
	if (options.first) {
		const entries = await railEntries(env, rows.slice(0, options.first), options.featuredSignals);
		return { meta: { ...meta, scope }, entries: entries.slice(0, limit), unread: rows.slice(options.first) };
	}
	const repo = new R2Repository<VideoObject>(env.videos);
	const readVideo = options.readVideo ?? ((id: string) => repo.getObject(id));
	const objects = await mapVideoReads(rows, (row) => readVideo(row.video_id).catch(() => null));
	const kept: RailEntry[] = [];
	let lastPosition = after;
	let consumed = 0;
	for (let i = 0; i < rows.length && kept.length < limit; i++) {
		consumed = i + 1;
		lastPosition = Number(rows[i].position);
		const video = objects[i];
		if (!video || !isVideoPubliclyVisible(video)) continue;
		kept.push(railEntry(rows[i], video, options.featuredSignals));
	}
	const videos = kept.map((e) => e.video);
	const named = options.names === false ? videos : ((await withChannelNames(env.channels, videos)) as VideoObject[]);
	const entries = kept.map((e, i) => ({ ...e, video: named[i] }));
	const more = consumed < rows.length || lastPosition < meta.items;
	return { meta: { ...meta, scope }, entries, nextCursor: more && entries.length > 0 ? encodeRailCursor(lastPosition) : undefined };
}

/** Pure: the label a client shows for a section, with the mode it reflects. */
export function railLabelFields(meta: RailMeta): { mode: RailMode; label: RailLabel; signalItems: number; computedAt: string } {
	return { mode: meta.mode, label: meta.label, signalItems: meta.signalItems, computedAt: meta.computedAt };
}

/** The ids of a rail in order (the first `limit`), or null when it can't be read. */
export async function railIds(env: { SEARCH_DB?: unknown }, rail: RailId, scope: string, limit: number): Promise<string[] | null> {
	const db = env.SEARCH_DB as Db | undefined;
	if (!db) return null;
	try {
		const read = (s: string) =>
			db
				.prepare('SELECT video_id FROM discovery_rail_items WHERE rail = ? AND scope = ? ORDER BY position LIMIT ?')
				.bind(rail, s, limit)
				.all<{ video_id: string }>();
		let { results = [] } = await read(scope);
		if (results.length === 0 && scope.startsWith('lang:')) ({ results = [] } = await read(''));
		return results.map((r) => r.video_id);
	} catch (error) {
		logger.warn('[Discovery] Rail ids read failed', { rail, scope, error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}
