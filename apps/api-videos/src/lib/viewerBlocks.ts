/**
 * Viewer blocks (wiki AUN-VIEWER-BLOCKS): channels and people one viewer chose not to see. Per viewer and
 * silent: nothing changes for anyone else and the blocked side is never told. Clients hide the blocked
 * side's videos, Shorts, posts, comments and live chat messages; the list follows the account across
 * devices (web, Android, Apple). Rows live in SEARCH_DB.viewer_blocks (search migration 0164).
 *
 * - `channel`: a channel id. Hides everything the channel published and comments posted as it.
 * - `user`: a person's account id. Hides their comments and live chat messages posted as themselves.
 */
import type { SearchDb } from '@al-ummah/shared-types';

export type ViewerBlockKind = 'channel' | 'user';

export const VIEWER_BLOCK_KINDS: readonly ViewerBlockKind[] = ['channel', 'user'];

/** Most entries one account keeps; also what one list and one merge read or write at most. */
export const MAX_VIEWER_BLOCKS = 500;

/** Channel and account ids as the platform makes them. */
export const BLOCK_TARGET_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface ViewerBlockRow {
	kind: ViewerBlockKind;
	id: string;
	blockedAt: string;
}

export function isBlockTarget(kind: unknown, id: unknown): kind is ViewerBlockKind {
	return (kind === 'channel' || kind === 'user') && typeof id === 'string' && BLOCK_TARGET_ID.test(id);
}

/** The viewer's blocks, newest first (idx_viewer_blocks_user_created), at most MAX_VIEWER_BLOCKS. */
export async function listViewerBlocks(db: SearchDb, userId: string): Promise<ViewerBlockRow[]> {
	const { results } = await db
		.prepare('SELECT kind, target_id, created_at FROM viewer_blocks WHERE user_id = ? ORDER BY created_at DESC, target_id LIMIT ?')
		.bind(userId, MAX_VIEWER_BLOCKS)
		.all<{ kind: ViewerBlockKind; target_id: string; created_at: string }>();
	return (results ?? []).map((r) => ({ kind: r.kind, id: r.target_id, blockedAt: r.created_at }));
}

export async function countViewerBlocks(db: SearchDb, userId: string): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS n FROM viewer_blocks WHERE user_id = ?').bind(userId).first<{ n: number }>();
	return Number(row?.n ?? 0);
}

export async function hasViewerBlock(db: SearchDb, userId: string, kind: ViewerBlockKind, id: string): Promise<boolean> {
	const row = await db.prepare('SELECT 1 AS hit FROM viewer_blocks WHERE user_id = ? AND kind = ? AND target_id = ?').bind(userId, kind, id).first<{ hit: number }>();
	return !!row;
}

/** Blocks (idempotent: blocking again keeps the first date). True when a row was added. */
export async function addViewerBlock(db: SearchDb, userId: string, kind: ViewerBlockKind, id: string, now = new Date()): Promise<boolean> {
	const result = await db.prepare('INSERT OR IGNORE INTO viewer_blocks (user_id, kind, target_id, created_at) VALUES (?, ?, ?, ?)').bind(userId, kind, id, now.toISOString()).run();
	return Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0) > 0;
}

/** Unblocks; true when a block was there. */
export async function removeViewerBlock(db: SearchDb, userId: string, kind: ViewerBlockKind, id: string): Promise<boolean> {
	const result = await db.prepare('DELETE FROM viewer_blocks WHERE user_id = ? AND kind = ? AND target_id = ?').bind(userId, kind, id).run();
	return Number((result as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0) > 0;
}

/** Account erasure: the account's own blocks, and every block that names it as a person. Rows removed. */
export async function eraseViewerBlocks(db: SearchDb, userId: string): Promise<number> {
	const own = await db.prepare('DELETE FROM viewer_blocks WHERE user_id = ?').bind(userId).run();
	const named = await db.prepare("DELETE FROM viewer_blocks WHERE kind = 'user' AND target_id = ?").bind(userId).run();
	const changes = (r: unknown) => Number((r as { meta?: { changes?: number } } | null)?.meta?.changes ?? 0);
	return changes(own) + changes(named);
}

/** The viewer's blocked ids by kind: what lists leave out for them (lib/viewer-block-filter.ts). */
export interface ViewerBlockSet {
	channels: ReadonlySet<string>;
	users: ReadonlySet<string>;
}

/** One indexed read of the viewer's blocks (the primary key's user_id prefix), as sets. */
export async function viewerBlockSet(db: SearchDb, userId: string): Promise<ViewerBlockSet> {
	const { results } = await db
		.prepare('SELECT kind, target_id FROM viewer_blocks WHERE user_id = ? LIMIT ?')
		.bind(userId, MAX_VIEWER_BLOCKS)
		.all<{ kind: ViewerBlockKind; target_id: string }>();
	const channels = new Set<string>();
	const users = new Set<string>();
	for (const row of results ?? []) (row.kind === 'channel' ? channels : users).add(row.target_id);
	return { channels, users };
}
