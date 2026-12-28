/**
 * The subscription feed from the D1 search index
 * (docs/architecture/SCALABILITY-AUDIT.md, AV-16): the newest discoverable
 * videos (search_videos: public, ready, not scheduled, not removed) of the
 * subscribed channels and, while collaborations are on, the ones these
 * channels are credited on (AUN-958, R15).
 */
import { BEFORE_EVERY_DATE, buildFtsQuery, creditedFeedQuery, kidsListedSql, type FeedPosition, type SearchDb } from '@al-ummah/shared-types';
import { collaborationsOn } from './credits';
import { logger } from './logger';

/** The cursor of a feed: `<date>.<id>` of the last video looked at, the date negative before 1970. An older one is a number, the offset. */
export const feedCursor = (position: FeedPosition): string => `${position.at.toString(36)}.${position.id}`;

export function feedPosition(cursor: string | null | undefined): FeedPosition | null {
	const match = /^(-?[0-9a-z]{1,11})\.(.{1,128})$/.exec(cursor ?? '');
	return match ? { at: parseInt(match[1], 36), id: match[2] } : null;
}

/**
 * The own videos: the newest `?2`, after `?3` and `?4`. Among the newest video of each channel, the date of the `?2`th is as
 * far back as the page can reach, so of each channel only what is newer is read: a page costs a seek for each channel
 * and at most a page of each that has something in it, however many videos they hold.
 */
const ownFeedSql = (after: boolean) => {
	const next = `channel_id = f.value AND visible = 1 AND created_at IS NOT NULL${after ? ' AND created_at <= ?3 AND (created_at < ?3 OR id > ?4)' : ''}`;
	return `WITH newest AS MATERIALIZED (
			SELECT f.value AS value, (SELECT created_at FROM search_videos INDEXED BY idx_search_videos_channel_created WHERE ${next} ORDER BY created_at DESC LIMIT 1) AS at FROM json_each(?1) f),
		reach AS MATERIALIZED (SELECT at FROM newest WHERE at IS NOT NULL ORDER BY at DESC LIMIT 1 OFFSET ?2 - 1)
		SELECT v.id AS id, v.created_at AS at FROM newest f CROSS JOIN search_videos v ON f.at IS NOT NULL AND v.rowid IN (
			SELECT rowid FROM search_videos INDEXED BY idx_search_videos_channel_created WHERE ${next} AND created_at >= COALESCE((SELECT at FROM reach), ${BEFORE_EVERY_DATE}) ORDER BY created_at DESC, id LIMIT ?2)
		ORDER BY v.created_at DESC, v.id LIMIT ?2`;
};

export interface FeedPage {
	ids: string[];
	/** Of these, the ones a followed channel is credited on */
	credited: Set<string>;
	next: FeedPosition | null;
}

/** One page of the feed after a position, newest first. Null when the index can't be read. */
export async function subscriptionFeedPage(env: { SEARCH_DB?: unknown }, channelIds: string[], limit: number, after: FeedPosition | null = null): Promise<FeedPage | null> {
	const db = env.SEARCH_DB as SearchDb | undefined;
	if (!db) return null;
	const channels = [...new Set(channelIds.filter(Boolean))];
	if (!channels.length) return { ids: [], credited: new Set(), next: null };
	// One more says whether there is a next page
	const take = limit + 1;
	const rowsOf = async (sql: string, params: unknown[]) => ((await db.prepare(sql).bind(...params).all<{ id: string; at: number }>()).results ?? []).map((row) => ({ id: row.id, at: Number(row.at) }));
	try {
		const own = await rowsOf(ownFeedSql(!!after), [JSON.stringify(channels), take, ...(after ? [after.at, after.id] : [])]);
		let credited: FeedPosition[] = [];
		if (await collaborationsOn(env)) {
			const part = creditedFeedQuery(channels, own.length < take ? BEFORE_EVERY_DATE : own[own.length - 1].at, take, after);
			credited = await rowsOf(`SELECT id, created_at AS at FROM (${part.sql})`, part.params).catch((error) => {
				logger.error('[SubscriptionFeed] Credited videos not read; the page holds the own ones', { error: error instanceof Error ? error.message : String(error) });
				return [];
			});
		}
		const all = [...own, ...credited].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
		const page = all.slice(0, limit);
		return { ids: page.map((v) => v.id), credited: new Set(credited.map((v) => v.id)), next: all.length > limit ? page[page.length - 1] : null };
	} catch (error) {
		logger.warn('[SubscriptionFeed] Search index query failed; scanning a bounded page', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

const CHANNELS_PER_QUERY = 90;
/** Deepest offset served. */
export const MAX_FEED_OFFSET = 10_000;

interface Db {
	prepare(sql: string): { bind(...values: unknown[]): unknown };
	batch(statements: unknown[]): Promise<Array<{ results?: unknown[] }>>;
}

/**
 * One page of the own videos by offset, for an older app that still holds a number as its cursor, with their total:
 * one query per 90 channels, in one batch. Null when the index can't be read.
 */
export async function subscriptionFeedIds(
	env: { SEARCH_DB?: unknown },
	channelIds: string[],
	limit: number,
	offset: number,
): Promise<{ ids: string[]; total: number } | null> {
	const db = env.SEARCH_DB as Db | undefined;
	if (!db) return null;
	const channels = [...new Set(channelIds.filter(Boolean))];
	if (channels.length === 0) return { ids: [], total: 0 };
	const from = Math.min(MAX_FEED_OFFSET, Math.max(0, offset));
	const need = from + limit;
	const chunks: string[][] = [];
	for (let i = 0; i < channels.length; i += CHANNELS_PER_QUERY) chunks.push(channels.slice(i, i + CHANNELS_PER_QUERY));
	try {
		const statements = chunks.flatMap((chunk) => {
			const marks = chunk.map(() => '?').join(', ');
			return [
				db.prepare(`SELECT id, created_at FROM search_videos WHERE visible = 1 AND channel_id IN (${marks}) ORDER BY created_at DESC, id LIMIT ?`).bind(...chunk, need),
				db.prepare(`SELECT COUNT(*) AS n FROM search_videos WHERE visible = 1 AND channel_id IN (${marks})`).bind(...chunk),
			];
		});
		const results = await db.batch(statements);
		const rows: Array<{ id: string; created_at: number | null }> = [];
		let total = 0;
		for (let i = 0; i < results.length; i += 2) {
			rows.push(...((results[i].results ?? []) as Array<{ id: string; created_at: number | null }>));
			total += Number(((results[i + 1].results ?? [])[0] as { n?: number } | undefined)?.n ?? 0);
		}
		rows.sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0) || a.id.localeCompare(b.id));
		return { ids: rows.slice(from, from + limit).map((r) => r.id), total };
	} catch (error) {
		logger.warn('[SubscriptionFeed] Search index query failed; scanning a bounded page', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/** Candidates the legacy video search scores (SCALABILITY-AUDIT AV-16). */
export const SEARCH_CANDIDATES = 200;

/** Narrows publicSearchCandidateIds to a list: title matches only, its filters and its order. */
export interface SearchCandidateOptions {
	/** Every word of the query (the last one by its start) in the title, in any of its languages */
	titleOnly?: boolean;
	/** List order instead of the best match first */
	order?: 'date' | 'views';
	category?: string;
	format?: 'short' | 'video';
	liveOnly?: boolean;
}

/**
 * Ids of discoverable videos for `/api/videos/search` without channels, and
 * for the title filter of `/api/videos` without a channel: the best full-text
 * matches of `query` (any word), or the newest when there is no query. At most
 * SEARCH_CANDIDATES, however many match. It used to read up to 20 × 1000 objects.
 * Returns null when SEARCH_DB is not bound or the query fails.
 */
export async function publicSearchCandidateIds(env: { SEARCH_DB?: unknown }, query: string | undefined, options: SearchCandidateOptions = {}): Promise<string[] | null> {
	const db = env.SEARCH_DB as { prepare(sql: string): { bind(...values: unknown[]): { all<T>(): Promise<{ results?: T[] }> } } } | undefined;
	if (!db) return null;
	try {
		const match = query ? buildFtsQuery(query, options.titleOnly ? { mode: 'all', column: 'title' } : { mode: 'any' }) : null;
		// Text without a word matches no title
		if (options.titleOnly && !match) return [];
		const where = ['b.visible = 1'];
		const binds: unknown[] = [];
		if (options.category) {
			where.push('b.category = ?');
			binds.push(options.category);
			const kids = kidsListedSql(options.category, 'b.kids');
			if (kids) where.push(kids);
		}
		if (options.format) where.push(`b.is_short = ${options.format === 'short' ? 1 : 0}`);
		if (options.liveOnly) where.push('b.is_live = 1');
		const order = options.order === 'views' ? 'b.views DESC, b.id' : options.order === 'date' ? 'b.created_at DESC, b.id' : null;
		const { results } = match
			? await db.prepare(
				`SELECT b.id FROM search_videos_fts JOIN search_videos b ON b.rowid = search_videos_fts.rowid
				 WHERE search_videos_fts MATCH ? AND ${where.join(' AND ')} ORDER BY ${order ?? 'bm25(search_videos_fts, 10.0, 2.0)'} LIMIT ?`,
			).bind(match, ...binds, SEARCH_CANDIDATES).all<{ id: string }>()
			: await db.prepare(`SELECT b.id FROM search_videos b WHERE ${where.join(' AND ')} ORDER BY ${order ?? 'b.created_at DESC, b.id'} LIMIT ?`).bind(...binds, SEARCH_CANDIDATES).all<{ id: string }>();
		return (results ?? []).map((r) => r.id);
	} catch (error) {
		logger.warn('[VideoSearch] Search index query failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}
