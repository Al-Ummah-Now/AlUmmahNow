/**
 * The Creators list and its counts from `creator_totals` and `index_counters` (migration 0154,
 * #689), once the admin job has filled them (lib/admin/adminListIndexes.ts).
 *
 * Every page is a keyset seek in one of the table's order indexes (equal prefix, then one range
 * per arm, as lib/search/ownership.ts keysetArms), however deep; totals and notices read
 * maintained counts. Two orders cannot be counters and read an index range instead, whose size
 * is the answer: users who hit an upload limit in a window (idx_creator_totals_hits), and a
 * search (prefix seeks of the name, user name and email, at most SEARCH_ARM_LIMIT each).
 *
 * Order: users who need a tier first (only while the default tier does not allow uploads), then
 * most videos, most channels, name. "Hit a limit lately" is a filter, newest hit first, and a
 * per-row badge, not a sort key (a rolling window cannot be kept in an index).
 */
import type { AdminCreatorFilter } from '@al-ummah/shared-types';
import { readCounters } from './adminListIndexes';

type Db = D1Database;
type Row = Record<string, unknown>;

/** Most matches of each search arm (name, user name, email). */
export const SEARCH_ARM_LIMIT = 1000;
/** Deepest `page` honoured without a cursor (old ?page= links). */
export const MAX_PAGE_OFFSET = 10_000;

interface OrderColumn {
	expr: string;
	dir: 'ASC' | 'DESC';
	text?: boolean;
}

type OrderName = 'needs' | 'content' | 'hits';

const ORDERS: Record<OrderName, OrderColumn[]> = {
	needs: [
		{ expr: 'needs_tier', dir: 'DESC' },
		{ expr: 'videos', dir: 'DESC' },
		{ expr: 'channels', dir: 'DESC' },
		{ expr: 'sort_name', dir: 'ASC', text: true },
		{ expr: 'user_id', dir: 'ASC', text: true },
	],
	content: [
		{ expr: 'videos', dir: 'DESC' },
		{ expr: 'channels', dir: 'DESC' },
		{ expr: 'sort_name', dir: 'ASC', text: true },
		{ expr: 'user_id', dir: 'ASC', text: true },
	],
	hits: [
		{ expr: 'last_hit_at', dir: 'DESC' },
		{ expr: 'user_id', dir: 'ASC', text: true },
	],
};

export const CREATOR_CURSOR_PREFIX = 'ct:';

export function encodeCreatorCursor(order: OrderName, values: Array<string | number>): string {
	const bytes = new TextEncoder().encode(JSON.stringify([order, ...values]));
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return CREATOR_CURSOR_PREFIX + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The cursor's values for `order`, or null (malformed, or another order's). */
export function decodeCreatorCursor(cursor: string | null | undefined, order: OrderName): Array<string | number> | null {
	if (!cursor?.startsWith(CREATOR_CURSOR_PREFIX)) return null;
	try {
		const b64 = cursor.slice(CREATOR_CURSOR_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
		const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
		const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)))) as unknown;
		if (!Array.isArray(parsed) || parsed[0] !== order) return null;
		const values = parsed.slice(1);
		const columns = ORDERS[order];
		if (values.length !== columns.length) return null;
		const typed = columns.every((c, i) => (c.text ? typeof values[i] === 'string' : typeof values[i] === 'number' && Number.isFinite(values[i])));
		return typed ? (values as Array<string | number>) : null;
	} catch {
		return null;
	}
}

/**
 * A column as an expression no index can serve: `+expr` (numbers) or `expr || ''` (text). A search
 * reads its matches by key and orders them by value, so no order or filter index takes over the read.
 */
export function unindexed(expr: string, text?: boolean): string {
	return text ? `${expr} || ''` : `+${expr}`;
}

/**
 * "After `values` in `columns` order" as disjoint arms, deepest first: arm i fixes the first i
 * columns and takes column i past its value (per-column direction). Each arm is one seek of the
 * order's index (equalities, then one range); concatenated in arm order they continue the list.
 * `byValue`: the columns as unindexed expressions (a search's matches, see `unindexed`).
 */
export function mixedKeysetArms(columns: OrderColumn[], values: unknown[], byValue = false): Array<{ where: string; params: unknown[]; orderBy: string }> {
	const col = (c: OrderColumn) => (byValue ? unindexed(c.expr, c.text) : c.expr);
	const arms: Array<{ where: string; params: unknown[]; orderBy: string }> = [];
	for (let i = columns.length - 1; i >= 0; i--) {
		const parts = columns.slice(0, i).map((c) => `${col(c)} = ?`);
		parts.push(`${col(columns[i])} ${columns[i].dir === 'DESC' ? '<' : '>'} ?`);
		arms.push({ where: parts.join(' AND '), params: values.slice(0, i + 1), orderBy: columns.slice(i).map((c) => `${col(c)} ${c.dir}`).join(', ') });
	}
	return arms;
}

export interface CreatorIndexQuery {
	q?: string;
	filter?: AdminCreatorFilter;
	tierId?: string;
	page?: number;
	pageSize: number;
	cursor?: string | null;
	/** The default tier does not allow uploads: creators with content and no tier need one (and are listed first). */
	needsTierApplies: boolean;
	nowMs: number;
}

export interface CreatorIndexPage {
	rows: Row[];
	total: number;
	cursor: string;
}

/**
 * Prefix range of a search term: [term, term + U+10FFFF). Keys compare as UTF-8 bytes (BINARY), and
 * U+10FFFF sorts after every other character, so the range holds every key starting with the term.
 */
function prefixRange(term: string): [string, string] {
	return [term, `${term}\u{10FFFF}`];
}

/** SQLite's lower(): ASCII letters only, so a term folds exactly as the stored keys were. */
export function sqliteLower(value: string): string {
	return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** One page of creator_totals rows (user_id, channels, videos, tier_id, last_hit_at), with the total and the next cursor. */
export async function creatorIndexPage(db: Db, query: CreatorIndexQuery): Promise<CreatorIndexPage> {
	const empty = { rows: [], total: 0, cursor: '' };
	const rawFilter = query.filter === 'all' ? undefined : query.filter;
	// Pairs nothing can match: no read
	if (rawFilter === 'needs_tier' && (!query.needsTierApplies || (query.tierId && query.tierId !== 'none'))) return empty;
	if (rawFilter === 'assigned' && query.tierId === 'none') return empty;
	// Redundant pairs read as the one list they are (its own index and maintained total): needing a
	// tier is the untiered list already, and a tier's users are all assigned
	const tierId = rawFilter === 'needs_tier' && query.tierId === 'none' ? undefined : query.tierId;
	const filter = rawFilter === 'assigned' && tierId ? undefined : rawFilter;

	const raw = query.q?.trim().replace(/^@/, '') ?? '';
	const term = sqliteLower(raw);
	// A search reads its matches by key (the prefix seeks and the id below), then filters and orders
	// them by value: every filter and order column is unindexed, so no index walk takes over
	const searched = !!term;
	const col = (expr: string, text?: boolean) => (searched ? unindexed(expr, text) : expr);
	const weekAgo = Math.floor(query.nowMs / 1000) - 7 * 86400;
	const where: string[] = [];
	const params: unknown[] = [];
	let order: OrderName = query.needsTierApplies ? 'needs' : 'content';
	// The tier, assigned and limit-hit lists read their own index (tier_id, the assigned or the hits
	// index): `+is_creator` keeps the planner off the is_creator indexes, which would need a sort
	where.push(searched || tierId || filter === 'assigned' || filter === 'limited' ? '+is_creator = 1' : 'is_creator = 1');
	// The limit-hit list reads the recent-hits range, and the tier only filters it (no tier walk)
	const tierCol = searched || filter === 'limited' ? unindexed('tier_id', true) : 'tier_id';
	if (tierId === 'none') where.push(`${tierCol} IS NULL`);
	else if (tierId) {
		where.push(`${tierCol} = ?`);
		params.push(tierId);
	}
	if (tierId) order = 'content';
	if (filter === 'needs_tier') where.push(`${col('needs_tier')} = 1`);
	if (filter === 'assigned') {
		where.push(`${col('tier_id', true)} IS NOT NULL`);
		order = 'content';
	}
	if (filter === 'limited') {
		where.push(`${col('last_hit_at')} >= ?`);
		params.push(weekAgo);
		order = 'hits';
	}
	// Search: prefix seeks of the name, user name and email, and the exact id (the cost follows the matches)
	if (searched) {
		const [lo, hi] = prefixRange(term);
		where.push(`user_id IN (
			SELECT user_id FROM (SELECT user_id FROM creator_totals WHERE name_key >= ? AND name_key < ? LIMIT ${SEARCH_ARM_LIMIT})
			UNION SELECT user_id FROM (SELECT user_id FROM creator_totals WHERE handle_key >= ? AND handle_key < ? LIMIT ${SEARCH_ARM_LIMIT})
			UNION SELECT user_id FROM (SELECT user_id FROM creator_totals WHERE email_key >= ? AND email_key < ? LIMIT ${SEARCH_ARM_LIMIT})
			UNION SELECT ?)`);
		params.push(lo, hi, lo, hi, lo, hi, raw);
	}

	const columns = ORDERS[order];
	const select = `SELECT user_id, channels, videos, tier_id, last_hit_at, needs_tier, sort_name FROM creator_totals`;
	const limit = query.pageSize;
	const after = decodeCreatorCursor(query.cursor, order);
	let rows: Row[];
	if (after) {
		const arms = mixedKeysetArms(columns, after, searched);
		const sql = arms.map((arm, i) => `SELECT * FROM (SELECT ${i} AS arm, * FROM (${select} WHERE ${[...where, arm.where].join(' AND ')} ORDER BY ${arm.orderBy} LIMIT ?))`).join(' UNION ALL ');
		const { results } = await db.prepare(sql).bind(...arms.flatMap((arm) => [...params, ...arm.params, limit + 1])).all<Row>();
		// Arm order, then each arm's own order (a stable sort keeps it)
		rows = (results ?? []).map((r, n) => ({ r, n })).sort((a, b) => Number(a.r.arm) - Number(b.r.arm) || a.n - b.n).map((x) => x.r).slice(0, limit + 1);
	} else {
		// No cursor (or one of another order: the filter changed): from the top, or an old ?page= link's offset
		const offset = query.cursor ? 0 : Math.min(Math.max(0, ((query.page ?? 1) - 1) * limit), MAX_PAGE_OFFSET);
		const { results } = await db
			.prepare(`${select} WHERE ${where.join(' AND ')} ORDER BY ${columns.map((c) => `${col(c.expr, c.text)} ${c.dir}`).join(', ')} LIMIT ?${offset ? ' OFFSET ?' : ''}`)
			.bind(...params, limit + 1, ...(offset ? [offset] : []))
			.all<Row>();
		rows = results ?? [];
	}
	const page = rows.slice(0, limit);
	const last = page[page.length - 1];
	const cursor = rows.length > limit && last ? encodeCreatorCursor(order, columns.map((c) => (c.text ? String(last[c.expr]) : Number(last[c.expr])))) : '';
	return { rows: page, total: await creatorTotal(db, { ...query, filter, tierId }, where, params, searched), cursor };
}

/**
 * The list's total: a maintained count for each single filter; for a search or the limit-hit
 * window, a count over that bounded index range; -1 (not known) for other combinations.
 */
async function creatorTotal(db: Db, query: CreatorIndexQuery, where: string[], params: unknown[], searched: boolean): Promise<number> {
	const { filter, tierId } = query;
	if (searched || filter === 'limited') {
		const row = await db.prepare(`SELECT COUNT(*) AS n FROM creator_totals WHERE ${where.join(' AND ')}`).bind(...params).first<{ n: number }>();
		return Number(row?.n) || 0;
	}
	if (filter && tierId) return -1;
	const name = tierId === 'none'
		? 'creators:no_tier'
		: tierId
			? `creators:tier:${tierId}`
			: filter === 'needs_tier'
				? 'creators:needs_tier'
				: filter === 'assigned'
					? 'creators:assigned'
					: 'creators:all';
	return (await readCounters(db as never, [name])).get(name) ?? 0;
}

/** Users who hit an upload limit since `sinceSeconds` (their latest hit is in the window): a range of idx_creator_totals_hits. */
export async function limitHittersSince(db: Db, sinceSeconds: number): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS n FROM creator_totals WHERE last_hit_at >= ?').bind(sinceSeconds).first<{ n: number }>();
	return Number(row?.n) || 0;
}

/** The tier counts from the maintained counts: a seek of the creators:tier: counters, and profiles without a tier. */
export async function tierCountsFromIndex(db: Db): Promise<{ byTier: Record<string, number>; none: number }> {
	const [byTier, none] = await Promise.all([
		db.prepare("SELECT name, value FROM index_counters WHERE name > 'creators:tier:' AND name < 'creators:tier;' AND value > 0").all<{ name: string; value: number }>(),
		readCounters(db as never, ['creators:profiles_no_tier']),
	]);
	return {
		byTier: Object.fromEntries((byTier.results ?? []).map((r) => [r.name.slice('creators:tier:'.length), Number(r.value) || 0])),
		none: none.get('creators:profiles_no_tier') ?? 0,
	};
}

/** The Creators notices from the maintained counts (`with24h: false` skips the 24-hour count: 0). */
export async function creatorNoticesFromIndex(db: Db, nowMs: number, needsTierApplies: boolean, with24h = true): Promise<{ needsTier: number; limitHits7d: number; limitHits24h: number }> {
	const now = Math.floor(nowMs / 1000);
	const [counts, limitHits7d, limitHits24h] = await Promise.all([
		readCounters(db as never, ['creators:needs_tier']),
		limitHittersSince(db, now - 7 * 86400),
		with24h ? limitHittersSince(db, now - 86400) : Promise.resolve(0),
	]);
	return { needsTier: needsTierApplies ? counts.get('creators:needs_tier') ?? 0 : 0, limitHits7d, limitHits24h };
}

/** Each listed user's limit hits in the window and their latest hit (the page's users only; upload_limit_hits (user_id, hit_at)). */
export async function hitsOf(db: Db, ids: string[], sinceSeconds: number): Promise<Map<string, number>> {
	if (!ids.length) return new Map();
	const { results } = await db
		.prepare('SELECT user_id, COUNT(*) AS n FROM upload_limit_hits WHERE user_id IN (SELECT value FROM json_each(?)) AND hit_at >= ? GROUP BY user_id')
		.bind(JSON.stringify(ids), sinceSeconds)
		.all<{ user_id: string; n: number }>();
	return new Map((results ?? []).map((r) => [r.user_id, Number(r.n) || 0]));
}
