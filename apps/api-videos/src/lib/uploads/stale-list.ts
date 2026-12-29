/**
 * The list behind admin Stale uploads (docs/media-delivery/SLOW-UPLOADS.md): one row in `upload_reaper_items` for each result
 * of the upload reaper, so that opening the page reads one page of rows. The result itself stays the object
 * `ops/upload-reaper/items/<videoId>.json` (reaper.ts), which alone decides; a row that could not be written is put right by
 * the hourly comparison.
 */
import { withStorageRetry } from '@al-ummah/shared-types';
import { logger } from '../logger';
import { bunnyRef } from '../media/providers/bunny';
import { itemKey, REAPER_ITEM_PREFIX, type ItemStatus, type ReaperEnv, type ReaperItem } from './reaper';

type ListEnv = Pick<ReaperEnv, 'global_settings' | 'SEARCH_DB'>;

/** Written when every result has been in the table once */
export const LIST_FILLED_KEY = 'ops/upload-reaper/list-filled.json';
/** Results one comparison reads at most; the next one goes on */
export const MAX_READS = 2000;
const TOGETHER = 50;

function upsert(db: D1Database, item: ReaperItem, etag: string | null): D1PreparedStatement {
	// A comparison (with an etag) states what is stored; of two writes the later one stays
	return db
		.prepare(
			`INSERT INTO upload_reaper_items (video_id, status, updated_at, etag, item) VALUES (?1, ?2, ?3, ?4, ?5)
			 ON CONFLICT (video_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, etag = excluded.etag, item = excluded.item
			 WHERE excluded.etag IS NOT NULL OR excluded.updated_at >= upload_reaper_items.updated_at`,
		)
		.bind(item.videoId, item.status, item.updatedAt || item.firstSeenAt || new Date(0).toISOString(), etag, JSON.stringify(item));
}

/** After a result was stored. Never throws: the result stands, and the comparison brings a missed row. */
export async function noteStaleItem(env: ListEnv, item: ReaperItem): Promise<void> {
	const db = env.SEARCH_DB;
	if (!db) return;
	try {
		await withStorageRetry('put', () => upsert(db, item, null).run());
	} catch (error) {
		logger.error('[UploadReaper] The list row was not written; the hourly comparison writes it', { videoId: item.videoId, error: error instanceof Error ? error.message : String(error) });
	}
}

/** The rows of a video that is deleted for good; its results go in deleteVideoSideRecords (lib/videoSideRecords.ts). */
export async function deleteStaleItemRows(db: Pick<D1Database, 'prepare'>, videoId: string, record?: object | null): Promise<void> {
	await db.prepare('DELETE FROM upload_reaper_items WHERE video_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(reaperIdsOf(videoId, record))).run();
}

/** The ids the reaper may know a video by: ours, and Bunny's of its copy there */
export function reaperIdsOf(videoId: string, record?: object | null): string[] {
	const guid = record ? bunnyRef({ ...record, id: videoId } as never) : null;
	return guid && guid !== videoId ? [videoId, guid] : [videoId];
}

/**
 * Removes the rows whose result is gone: one read just before its video was deleted can be written after it. A row written
 * since it was looked at stays, and so does one whose result is there after all.
 */
async function removeRowsWithoutResult(env: ListEnv, db: D1Database, stored: ReadonlySet<string>): Promise<number> {
	let removed = 0;
	let after = '';
	for (;;) {
		const { results } = await db
			.prepare('SELECT video_id, updated_at FROM upload_reaper_items WHERE video_id > ? ORDER BY video_id LIMIT 1000')
			.bind(after)
			.all<{ video_id: string; updated_at: string }>();
		const last = results.at(-1);
		if (!last) return removed;
		after = last.video_id;
		const without = results.filter((row) => !stored.has(row.video_id));
		for (let i = 0; i < without.length; i += TOGETHER) {
			const heads = await Promise.all(without.slice(i, i + TOGETHER).map(async (row) => ((await env.global_settings.head(itemKey(row.video_id))) ? null : row)));
			const gone = heads.filter((row) => row !== null);
			if (gone.length) await db.batch(gone.map((row) => db.prepare('DELETE FROM upload_reaper_items WHERE video_id = ? AND updated_at = ?').bind(row.video_id, row.updated_at)));
			removed += gone.length;
		}
	}
}

export interface StaleListComparison {
	/** Results that differed from their row */
	read: number;
	/** Rows whose result is gone */
	removed: number;
	complete: boolean;
}

/** Compares the stored results with their rows and reads only those that differ. Throws when a store fails; run again, it goes on. */
export async function compareStaleList(env: ListEnv, maxReads = MAX_READS): Promise<StaleListComparison> {
	const db = env.SEARCH_DB;
	if (!db) return { read: 0, removed: 0, complete: false };
	let read = 0;
	const stored = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await env.global_settings.list({ prefix: REAPER_ITEM_PREFIX, cursor, limit: 1000 });
		cursor = page.truncated ? page.cursor : undefined;
		const objects = page.objects.map((o) => ({ id: o.key.slice(REAPER_ITEM_PREFIX.length, -'.json'.length), etag: o.etag }));
		for (const { id } of objects) stored.add(id);
		const { results } = await db
			.prepare('SELECT video_id, etag FROM upload_reaper_items WHERE video_id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(objects.map((o) => o.id)))
			.all<{ video_id: string; etag: string | null }>();
		const known = new Map(results.map((row) => [row.video_id, row.etag]));
		const differ = objects.filter((o) => known.get(o.id) !== o.etag);
		for (let i = 0; i < differ.length; i += TOGETHER) {
			if (read >= maxReads) return { read, removed: 0, complete: false };
			const part = differ.slice(i, i + TOGETHER);
			const rows = await Promise.all(
				part.map(async ({ id }) => {
					const object = await withStorageRetry('get', () => env.global_settings.get(itemKey(id)));
					if (!object) return null;
					const item = await object.json<ReaperItem>().catch(() => null);
					if (!item?.status) {
						logger.warn('[UploadReaper] A stored result cannot be read', { videoId: id });
						return null;
					}
					return upsert(db, { ...item, videoId: id }, object.etag);
				}),
			);
			const found = rows.filter((row) => row !== null);
			if (found.length) await db.batch(found);
			read += part.length;
		}
	} while (cursor);
	return { read, removed: await removeRowsWithoutResult(env, db, stored), complete: true };
}

/** Results from before the table: the hourly run or the first opening brings them in, whichever is first. */
export async function fillStaleList(env: ListEnv): Promise<void> {
	if (await env.global_settings.head(LIST_FILLED_KEY)) return;
	await refreshStaleList(env);
}

/** The hourly run and "Scan now". */
export async function refreshStaleList(env: ListEnv): Promise<StaleListComparison> {
	const result = await compareStaleList(env);
	if (result.complete && !(await env.global_settings.head(LIST_FILLED_KEY))) {
		await env.global_settings.put(LIST_FILLED_KEY, JSON.stringify({ at: new Date().toISOString() }), { httpMetadata: { contentType: 'application/json' } });
	}
	return result;
}

export interface StaleListQuery {
	/** One status, `open` (what waits for a person: not deleted, skipped, kept or being checked), or every one */
	status?: ItemStatus | 'open' | 'all';
	limit: number;
	cursor?: string;
	/** Videos this reader may not see: neither listed nor counted */
	hide?: readonly string[];
}

/** One page, newest first, and the number of each status over the whole list (a status without results is missing). */
export async function staleListPage(env: ListEnv, { status, limit, cursor, hide = [] }: StaleListQuery): Promise<{ items: ReaperItem[]; counts: Record<string, number>; nextCursor: string | null }> {
	const db = env.SEARCH_DB;
	if (!db) throw new Error('SEARCH_DB is not bound');
	const [before, id] = cursor?.split('~') ?? [];
	const where: string[] = [];
	const values: unknown[] = [];
	if (status === 'open') where.push(`status NOT IN ('deleted', 'skipped')`, `status NOT IN ('kept', 'checking')`); // The first is the index's own condition
	else if (status && status !== 'all') {
		where.push('status = ?');
		values.push(status);
	}
	if (before && id) {
		where.push('(updated_at, video_id) < (?, ?)');
		values.push(before, id);
	}
	const shown = 'video_id NOT IN (SELECT value FROM json_each(?))';
	const hidden = JSON.stringify(hide);
	const [page, totals] = await db.batch<{ video_id: string; updated_at: string; item: string } & { status: string; n: number }>([
		db
			.prepare(`SELECT video_id, updated_at, item FROM upload_reaper_items WHERE ${[...where, shown].join(' AND ')} ORDER BY updated_at DESC, video_id DESC LIMIT ?`)
			.bind(...values, hidden, limit + 1),
		db.prepare(`SELECT status, COUNT(*) AS n FROM upload_reaper_items WHERE ${shown} GROUP BY status`).bind(hidden),
	]);
	const rows = page.results.slice(0, limit);
	const last = page.results.length > limit ? rows[rows.length - 1] : undefined;
	return {
		items: rows.map((row) => JSON.parse(row.item) as ReaperItem),
		counts: Object.fromEntries(totals.results.map((row) => [row.status, row.n])),
		nextCursor: last ? `${last.updated_at}~${last.video_id}` : null,
	};
}
