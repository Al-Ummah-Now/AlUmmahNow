/**
 * Videos a viewer marked "Not interested" (Epic 29.11, #372). Per viewer and silent: what the site suggests
 * to them (Home, All videos, Recommended, up next, trending, Explore) leaves them out, on every device of the
 * account; search, channels, playlists, subscriptions and history still show them. Rows live in
 * SEARCH_DB.viewer_not_interested (search migration 0181); lib/viewer-block-filter.ts applies them.
 */
import type { SearchDb } from '@al-ummah/shared-types';

/** Most videos one account keeps; a newer one replaces the oldest, so marking a video never fails. */
export const MAX_NOT_INTERESTED = 500;

export interface NotInterestedRow {
	id: string;
	markedAt: string;
}

const changesOf = (result: unknown) => Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);

/** The viewer's list, newest first (idx_viewer_not_interested_user_created). */
export async function listNotInterested(db: SearchDb, userId: string): Promise<NotInterestedRow[]> {
	const { results } = await db
		.prepare('SELECT video_id, created_at FROM viewer_not_interested WHERE user_id = ? ORDER BY created_at DESC, video_id LIMIT ?')
		.bind(userId, MAX_NOT_INTERESTED)
		.all<{ video_id: string; created_at: string }>();
	return (results ?? []).map((r) => ({ id: r.video_id, markedAt: r.created_at }));
}

/** The viewer's ids, for the lists' filter. */
export async function notInterestedSet(db: SearchDb, userId: string): Promise<ReadonlySet<string>> {
	return new Set((await listNotInterested(db, userId)).map((r) => r.id));
}

async function insert(db: SearchDb, userId: string, videoId: string, at: number): Promise<boolean> {
	return changesOf(await db.prepare('INSERT OR IGNORE INTO viewer_not_interested (user_id, video_id, created_at) VALUES (?, ?, ?)').bind(userId, videoId, new Date(at).toISOString()).run()) > 0;
}

/** Marks a video (again: the first date stays), then drops what is past the most kept. True when added. */
export async function addNotInterested(db: SearchDb, userId: string, videoId: string, now = Date.now()): Promise<boolean> {
	return (await mergeNotInterested(db, userId, [videoId], now)) > 0;
}

/** Adds a list, newest first, one millisecond apart so it keeps its order. How many were new. */
export async function mergeNotInterested(db: SearchDb, userId: string, videoIds: readonly string[], now = Date.now()): Promise<number> {
	let added = 0;
	for (const [i, id] of [...new Set(videoIds)].entries()) if (await insert(db, userId, id, now - i)) added++;
	if (added) await dropOldest(db, userId);
	return added;
}

async function dropOldest(db: SearchDb, userId: string): Promise<void> {
	await db
		.prepare('DELETE FROM viewer_not_interested WHERE user_id = ?1 AND video_id IN (SELECT video_id FROM viewer_not_interested WHERE user_id = ?1 ORDER BY created_at DESC, video_id LIMIT -1 OFFSET ?2)')
		.bind(userId, MAX_NOT_INTERESTED)
		.run();
}

/** Takes a video off the list; true when it was on it. */
export async function removeNotInterested(db: SearchDb, userId: string, videoId: string): Promise<boolean> {
	return changesOf(await db.prepare('DELETE FROM viewer_not_interested WHERE user_id = ? AND video_id = ?').bind(userId, videoId).run()) > 0;
}

/** Account erasure. Rows removed. */
export async function eraseNotInterested(db: SearchDb, userId: string): Promise<number> {
	return changesOf(await db.prepare('DELETE FROM viewer_not_interested WHERE user_id = ?').bind(userId).run());
}
