/**
 * Admin community posts index (apps/api-videos/migrations/search/0154_admin_list_indexes.sql).
 *
 * The videos admin's Posts list includes drafts and scheduled posts, which search_posts (published
 * posts only) leaves out, so it has a table of its own: every post that is not deleted. It is
 * written with the search sync of each post write (syncSearchDocument in ./store.ts: api-videos'
 * bucket wrapper, the processor and the repair job all pass there), version-guarded like the other
 * indexes, and filled for older posts by the 'search.rebuild-admin-lists' admin job.
 */

import { COMMUNITY_POST_KEY } from './documents';
import { buildIndexText } from './normalize';
import { NOT_TOMBSTONED, tombstoneStatement, type SearchDb, type SearchStatement } from './store';

export const ADMIN_POSTS_TABLE = 'admin_posts';
/** Tombstone namespace of this index (the search table uses the bare entity type). */
export const ADMIN_POSTS_TOMBSTONE = 'admin:post';

/** The channel id in a post's R2 key (posts/<channelId>/<id>.json), or null for any other key. */
export function postChannelIdFromKey(key: string | null | undefined): string | null {
  const match = key ? COMMUNITY_POST_KEY.exec(key) : null;
  return match && match[2] !== 'index' ? match[1] : null;
}

export interface AdminPostIndexRow {
  id: string;
  channelId: string;
  ownerId: string | null;
  type: string | null;
  status: string | null;
  text: string;
  /** The words of `text` as the site search stores them (buildIndexText), for the word index. */
  searchText: string;
  likes: number;
  comments: number;
  createdAt: string | null;
  createdMs: number;
}

type Raw = Record<string, unknown>;

/** A re-sync of the same version writes nothing unless a column differs (reconcile passes re-read every post). */
const CHANGED = `(${['channel_id', 'owner_id', 'type', 'status', 'text', 'search_text', 'likes', 'comments', 'created_at', 'created_ms']
  .map((c) => `${ADMIN_POSTS_TABLE}.${c} IS NOT excluded.${c}`)
  .join(' OR ')})`;

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

function count(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * The admin row of a stored post, or null when the admin list leaves it out (deleted, or not a
 * post record). `channelId` comes from the key when the record has none.
 */
export function projectAdminPost(id: string, raw: unknown, channelIdFromKey?: string | null): AdminPostIndexRow | null {
  if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Raw;
  if (obj.id !== undefined && obj.id !== id) return null;
  if (obj.status === 'deleted' || obj.isDeleted === true) return null;
  const channelId = str(obj.channelId) ?? channelIdFromKey ?? null;
  if (!channelId) return null;
  const createdAt = str(obj.createdAt);
  const createdMs = createdAt ? Date.parse(createdAt) : NaN;
  return {
    id,
    channelId,
    ownerId: str(obj.userId),
    type: str(obj.type),
    status: str(obj.status),
    text: typeof obj.content === 'string' ? obj.content : '',
    searchText: buildIndexText(typeof obj.content === 'string' ? obj.content : ''),
    likes: count(obj.likes),
    comments: count(obj.comments),
    createdAt,
    createdMs: Number.isFinite(createdMs) ? createdMs : 0,
  };
}

/**
 * Statements that bring the post's admin row in line with the stored object (null = deleted).
 * A row is only replaced by an equal or newer version, and never by one at or before a delete:
 * - a real delete (null) tombstones at the newer of its version and the row's, then deletes the
 *   row whatever its version (a skewed clock can't leave it behind);
 * - a post marked deleted tombstones at its own version and drops an older or equal row, so an
 *   older snapshot can't bring it back while a newer write (a restore) can.
 */
export function adminPostStatements(db: SearchDb, id: string, object: unknown, version: number, channelIdFromKey?: string | null): SearchStatement[] {
  const row = object == null ? null : projectAdminPost(id, object, channelIdFromKey);
  if (!row) {
    if (object == null) {
      return [
        db.prepare(
          `INSERT INTO search_tombstones (entity, id, version)
           VALUES (?1, ?2, max(?3, COALESCE((SELECT source_version FROM ${ADMIN_POSTS_TABLE} WHERE id = ?2), 0)))
           ON CONFLICT(entity, id) DO UPDATE SET version = max(version, excluded.version)`,
        ).bind(ADMIN_POSTS_TOMBSTONE, id, version),
        db.prepare(`DELETE FROM ${ADMIN_POSTS_TABLE} WHERE id = ?`).bind(id),
      ];
    }
    return [
      tombstoneStatement(db, ADMIN_POSTS_TOMBSTONE, id, version),
      db.prepare(`DELETE FROM ${ADMIN_POSTS_TABLE} WHERE id = ? AND source_version <= ?`).bind(id, version),
    ];
  }
  return [
    db
      .prepare(
        `INSERT INTO ${ADMIN_POSTS_TABLE} (id, channel_id, owner_id, type, status, text, search_text, likes, comments, created_at, created_ms, source_version)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${NOT_TOMBSTONED}
         ON CONFLICT(id) DO UPDATE SET
           channel_id = excluded.channel_id, owner_id = excluded.owner_id, type = excluded.type, status = excluded.status,
           text = excluded.text, search_text = excluded.search_text, likes = excluded.likes, comments = excluded.comments, created_at = excluded.created_at,
           created_ms = excluded.created_ms, source_version = excluded.source_version
         WHERE excluded.source_version >= ${ADMIN_POSTS_TABLE}.source_version AND (excluded.source_version > ${ADMIN_POSTS_TABLE}.source_version OR ${CHANGED})`,
      )
      .bind(row.id, row.channelId, row.ownerId, row.type, row.status, row.text, row.searchText, row.likes, row.comments, row.createdAt, row.createdMs, version, ADMIN_POSTS_TOMBSTONE, row.id, version),
  ];
}

export async function syncAdminPost(db: SearchDb, id: string, object: unknown, version: number, channelIdFromKey?: string | null): Promise<void> {
  await db.batch(adminPostStatements(db, id, object, version, channelIdFromKey));
}
