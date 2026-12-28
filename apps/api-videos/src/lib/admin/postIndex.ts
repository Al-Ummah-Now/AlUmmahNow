/**
 * The videos admin's community posts list from `admin_posts` (migration 0154, #689): every post
 * that is not deleted, drafts and scheduled ones included, newest first. Each page is a keyset
 * seek of idx_admin_posts_created (or its channel / owner twin); a search reads the word index
 * (admin_posts_fts) by rowid, so its cost follows the matches. Used once the admin job has filled
 * the table (lib/admin/adminListIndexes.ts); the R2 scan in service.ts listPosts serves until then.
 */
import { buildFtsQuery, shownPostContent } from '@al-ummah/shared-types';
import { mixedKeysetArms, unindexed } from './creatorIndex';

type Row = Record<string, unknown>;

export const POST_CURSOR_PREFIX = 'pk:';
/** Most search matches one page reads (the newest of them come first). */
export const POST_SEARCH_LIMIT = 2000;

const ORDER = [
	{ expr: 'created_ms', dir: 'DESC' as const },
	{ expr: 'id', dir: 'ASC' as const, text: true },
];

export interface AdminPostItem {
	id: string;
	channelId: string;
	ownerId: string | null;
	type: string | null;
	text: string;
	likes: number;
	comments: number;
	createdAt: string | null;
}

export function encodePostCursor(createdMs: number, id: string): string {
	const bytes = new TextEncoder().encode(JSON.stringify([createdMs, id]));
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return POST_CURSOR_PREFIX + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodePostCursor(cursor: string | null | undefined): [number, string] | null {
	if (!cursor?.startsWith(POST_CURSOR_PREFIX)) return null;
	try {
		const b64 = cursor.slice(POST_CURSOR_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
		const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (ch) => ch.charCodeAt(0)))) as unknown;
		if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'number' || !Number.isFinite(parsed[0]) || typeof parsed[1] !== 'string') return null;
		return [parsed[0], parsed[1]];
	} catch {
		return null;
	}
}

/**
 * An FTS5 query for the words of `q`, as the site search builds it (buildFtsQuery): each word a
 * quoted prefix term, Arabic folded, a word with an article also matches without it, all words
 * required. Null when `q` has no searchable words.
 */
export function postMatchQuery(q: string): string | null {
	return buildFtsQuery(q);
}

/** One page of the admin posts list and the cursor of the next ('' after the last). */
export async function adminPostsPage(
	db: D1Database,
	query: { q?: string; channelId?: string; ownerId?: string; cursor?: string | null; pageSize?: number },
): Promise<{ items: AdminPostItem[]; nextCursor: string | null }> {
	const limit = Math.min(Math.max(Math.floor(query.pageSize ?? 20) || 20, 1), 100);
	const q = query.q?.trim();
	const searched = !!q;
	// A search reads its matches by rowid, then filters and orders them by value: the channel, owner
	// and order columns are unindexed (`unindexed`), so no index walk takes over the read
	const col = (expr: string, text?: boolean) => (searched ? unindexed(expr, text) : expr);
	const where: string[] = [];
	const params: unknown[] = [];
	if (query.channelId) {
		where.push(`${col('channel_id', true)} = ?`);
		params.push(query.channelId);
	}
	if (query.ownerId) {
		where.push(`${col('owner_id', true)} = ?`);
		params.push(query.ownerId);
	}
	if (q) {
		const match = postMatchQuery(q);
		// The newest POST_SEARCH_LIMIT matches (rowids grow with each new post), and the exact id
		where.push(`rowid IN (${match ? `SELECT r FROM (SELECT rowid AS r FROM admin_posts_fts WHERE admin_posts_fts MATCH ? ORDER BY rowid DESC LIMIT ${POST_SEARCH_LIMIT}) UNION ` : ''}SELECT rowid FROM admin_posts WHERE id = ?)`);
		if (match) params.push(match);
		params.push(q);
	}
	const select = 'SELECT id, channel_id, owner_id, type, text, likes, comments, created_at, created_ms FROM admin_posts';
	const after = decodePostCursor(query.cursor);
	let rows: Row[];
	if (after) {
		const arms = mixedKeysetArms(ORDER, after, searched);
		const sql = arms
			.map((arm, i) => `SELECT * FROM (SELECT ${i} AS arm, * FROM (${select} WHERE ${[...where, arm.where].join(' AND ')} ORDER BY ${arm.orderBy} LIMIT ?))`)
			.join(' UNION ALL ');
		const { results } = await db.prepare(sql).bind(...arms.flatMap((arm) => [...params, ...arm.params, limit + 1])).all<Row>();
		rows = (results ?? []).map((r, n) => ({ r, n })).sort((a, b) => Number(a.r.arm) - Number(b.r.arm) || a.n - b.n).map((x) => x.r).slice(0, limit + 1);
	} else {
		const { results } = await db
			.prepare(`${select}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${col('created_ms')} DESC, ${col('id', true)} ASC LIMIT ?`)
			.bind(...params, limit + 1)
			.all<Row>();
		rows = results ?? [];
	}
	const page = rows.slice(0, limit);
	const last = page[page.length - 1];
	return {
		items: page.map((r) => ({
			id: String(r.id),
			channelId: String(r.channel_id),
			ownerId: (r.owner_id as string | null) ?? null,
			type: (r.type as string | null) ?? null,
			text: typeof r.text === 'string' ? shownPostContent(r.type, r.text) : '',
			likes: Number(r.likes) || 0,
			comments: Number(r.comments) || 0,
			createdAt: (r.created_at as string | null) ?? null,
		})),
		nextCursor: rows.length > limit && last ? encodePostCursor(Number(last.created_ms) || 0, String(last.id)) : null,
	};
}
