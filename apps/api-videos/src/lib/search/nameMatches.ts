/**
 * Videos found by a channel's name (AUN-958, R17): its own and, while collaborations are on, the ones it is credited on.
 * They come after the matches of every word in a text, in a part of their own that pages by position. What the text
 * found is left out here.
 *
 * Reads: at most NAMED_CHANNELS channels, a page of each of their lists, and the text matches passed over. A list has an
 * order for its date, views and format alone. Any other filter looks at the newest FILTER_WINDOW of each list, so a
 * channel with thousands of videos is never read through.
 */
import { buildFtsQuery, creditedVideoArms, type ListPart, type SearchDb, type SearchQuery } from '@al-ummah/shared-types';

/** Channels one name stands for at most: the best matches */
export const NAMED_CHANNELS = 3;
/** Newest videos of each list a filter without an order of its own looks among */
export const FILTER_WINDOW = 200;

/** Where the part goes on: the value it is ordered by and the id of the last video */
export interface NamePosition {
	value: number;
	id: string;
}

export interface NamedVideoRow {
	id: string;
	payload: string;
	created_at: number | null;
	views: number;
	/** After every text match */
	rank: 0;
	channel_payload: string | null;
}

interface Page {
	/** The text search whose matches were listed before */
	listed: string;
	/** The search's filters on `d` and `c` (query.ts filterSql) */
	filters: { where: string[]; params: unknown[] };
	/** Published from this time on */
	since: number | null;
	limit: number;
	after: NamePosition | null;
}

export async function videosByChannelName(db: SearchDb, query: SearchQuery & { credits?: boolean }, page: Page): Promise<{ rows: NamedVideoRow[]; more: boolean; last: NamePosition | null }> {
	const { after, since, limit } = page;
	const none = { rows: [], more: false, last: after };
	const name = buildFtsQuery(query.q, { mode: 'all', column: 'title' });
	if (!name) return none;
	const { results: channels } = await db
		.prepare(`SELECT d.id FROM search_channels_fts JOIN search_channels d ON d.rowid = search_channels_fts.rowid
			WHERE search_channels_fts MATCH ? AND d.visible = 1 ORDER BY bm25(search_channels_fts, 10.0, 2.0) - d.popularity, d.rowid LIMIT ?`)
		.bind(name, NAMED_CHANNELS)
		.all<{ id: string }>();
	if (!channels?.length) return none;

	const popular = query.sort === 'popular';
	const take = limit + 1;
	// Visible, of a visible channel, what the filters ask, and not among the text matches
	const shown = (id: string): ListPart => ({
		sql: ` AND EXISTS (SELECT 1 FROM search_videos d LEFT JOIN search_channels c ON c.id = d.channel_id
			WHERE d.id = ${id} AND ${['d.visible = 1', '(c.id IS NULL OR c.visible = 1)', ...page.filters.where].join(' AND ')}
				AND d.rowid NOT IN (SELECT rowid FROM search_videos_fts WHERE search_videos_fts MATCH ?))`,
		params: [...page.filters.params, page.listed],
	});
	const from = (column: string): ListPart => (since === null ? { sql: '', params: [] } : { sql: ` AND ${column} >= ?`, params: [since] });
	const both = (a: ListPart, b: ListPart): ListPart => ({ sql: a.sql + b.sql, params: [...a.params, ...b.params] });
	const inWindow = !!(query.duration || query.language || query.category || query.verified || (query.date && popular));
	/** The videos of one list, its own or the credited ones */
	const listOf = (channelId: string, credited: boolean): ListPart => {
		const arms = (options: { popular: boolean; take: number; after: NamePosition | null; filter: ListPart }) =>
			credited
				? creditedVideoArms({ channelId, sort: options.popular ? 'popular' : 'latest', format: query.format === 'video' ? 'long' : query.format ?? 'all', limit: options.take, after: options.after, filter: options.filter })
				: ownArms(channelId, query.format, options);
		const column = credited ? 'item_at' : 'COALESCE(created_at, 0)';
		// Asked inside the list, so a page is never short of what comes after it
		if (!inWindow) return union(arms({ popular, take, after, filter: both(from(column), shown(credited ? 'item_id' : 'content_ownership.id')) }), 'k0, k1', take);
		const newest = union(arms({ popular: false, take: FILTER_WINDOW, after: null, filter: from(column) }), 'k0, k1', FILTER_WINDOW);
		const value = popular ? '(SELECT v.views FROM search_videos v WHERE v.id = w.k1)' : 'w.k0';
		const past = after ? ' WHERE k0 < ? OR (k0 = ? AND k1 < ?)' : '';
		return {
			sql: `SELECT k0, k1 FROM (SELECT ${value} AS k0, w.k1 AS k1 FROM (${newest.sql}) w WHERE 1 = 1${shown('w.k1').sql})${past} ORDER BY k0 DESC, k1 DESC LIMIT ?`,
			params: [...newest.params, ...shown('w.k1').params, ...(after ? [after.value, after.value, after.id] : []), take],
		};
	};
	const lists = channels.flatMap(({ id }) => [listOf(id, false), ...(query.credits ? [listOf(id, true)] : [])]);
	const pages = (await db.batch(lists.map((list) => db.prepare(list.sql).bind(...list.params)))) as Array<{ results?: Array<{ k0: number; k1: string }> }>;
	// Owned by one and credited to another of the channels: once
	const found = new Map(pages.flatMap((rows) => rows.results ?? []).map((row) => [row.k1, Number(row.k0)]));
	const order = [...found].map(([id, value]) => ({ id, value })).sort((a, b) => b.value - a.value || (a.id < b.id ? 1 : -1));
	const kept = order.slice(0, limit);
	if (!kept.length) return { ...none, more: order.length > 0 };
	const { results } = await db
		.prepare(`SELECT d.id, d.payload, d.created_at, d.views, 0 AS rank, c.payload AS channel_payload FROM json_each(?) j
			CROSS JOIN search_videos d ON d.id = j.value LEFT JOIN search_channels c ON c.id = d.channel_id ORDER BY j.key`)
		.bind(JSON.stringify(kept.map((v) => v.id)))
		.all<NamedVideoRow>();
	return { rows: results ?? [], more: order.length > limit, last: kept[kept.length - 1] };
}

const union = (arms: ListPart[], columns: string, take: number): ListPart => ({
	sql: `SELECT ${columns} FROM (${arms.map((arm) => `SELECT ${columns} FROM (${arm.sql})`).join(' UNION ALL ')}) ORDER BY k0 DESC, k1 DESC LIMIT ?`,
	params: [...arms.flatMap((arm) => arm.params), take],
});

/** The channel's own videos everyone may see, newest or most viewed first; the position as two ranges (ownership.ts keysetArms). */
function ownArms(channelId: string, format: SearchQuery['format'], options: { popular: boolean; take: number; after: NamePosition | null; filter: ListPart }): ListPart[] {
	const { after, filter } = options;
	const column = options.popular ? 'views' : 'COALESCE(created_at, 0)';
	const short = format ? ` AND is_short = ${format === 'short' ? 1 : 0}` : '';
	const arm = (past: string, params: unknown[], order: string): ListPart => ({
		sql: `SELECT ${column} AS k0, id AS k1 FROM content_ownership
			WHERE kind = 'video' AND channel_id = ? AND is_public = 1 AND is_hidden = 0 AND is_deleted = 0${short}${past}${filter.sql} ORDER BY ${order} LIMIT ?`,
		params: [channelId, ...params, ...filter.params, options.take],
	});
	if (!after) return [arm('', [], `${column} DESC, id DESC`)];
	return [arm(` AND ${column} = ? AND id < ?`, [after.value, after.id], 'id DESC'), arm(` AND ${column} < ?`, [after.value], `${column} DESC, id DESC`)];
}
