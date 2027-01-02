/**
 * Ownership index reads, rebuild pass and self-heal.
 *
 * Table: content_ownership (migrations/search/0002_content_ownership.sql),
 * written inline on every R2 put/delete of the videos and channels buckets
 * (lib/search/sync.ts) and by the processor for writes made elsewhere.
 *
 * Trust rule: a kind's rows are only used once search_meta holds
 * `ownership:complete:<kind>`, which a full pass sets after walking the whole
 * bucket (rows not seen during the pass are pruned). Until then, and whenever
 * the table is missing or a query fails, callers get `null` and fall back to
 * their bounded R2 scan, and `scheduleOwnershipHeal` queues the rebuild job
 * (admin-jobs queue; never run inside the request). A per-owner "has rows"
 * check is not enough: an owner with one new (indexed) and one old
 * (unindexed) channel would silently lose the old one.
 *
 * Once complete, a kind stays complete: an object whose write failed, or that
 * a pass could not read or index, is recorded in index_repairs and rewritten
 * by the repair job (./repairs.ts). One object never sends every reader back
 * to R2 scans.
 */

import { late } from '../late';
import {
  CHANNEL_ACCESS_TABLE,
  OWNERSHIP_TABLE,
  OwnershipKind,
  channelAccessStatements,
  SearchDb,
  SearchStatement,
  ownershipCompleteKey,
  ownershipDeleteStatement,
  ownershipDriftKey,
  legacyOwnershipCompleteKey,
  OWNERSHIP_DRIFT_SAMPLE,
  type OwnershipDrift,
  r2Version,
  tombstoneStatement,
  ownershipTombstone,
  ownershipInvalidatedKey,
  ownershipDirtyPrefix,
  ownershipUpsertStatement,
  syncOwnership,
  projectOwnership,
  STUDIO_VIDEO_STATUSES,
  StudioVideoStatus,
  OWNERSHIP_ADMIN_COLS_VERSION,
  NEEDS_ATTENTION_STATUS,
  ATTENTION_BITS,
  STUDIO_STUCK_AFTER_MS,
  INDEX_REPAIRS_TABLE,
  indexRepairStatement,
  ownershipObjectKey,
  liveMetadataStatements,
  LIVE_METADATA_TABLE,
  type LiveEventType,
  type LiveStreamKind,
  OWNERSHIP_SOURCES,
  ALL_OWNERSHIP_KINDS,
  type PlaylistSortVideo,
} from '@al-ummah/shared-types';
import type { ListedRow } from '../listedVideos';
import { logger } from '../logger';
import { IndexUnavailableError } from './index-unavailable';
import { syncCommentIndex } from '../admin/commentIndex';
import { tallyPass } from './videoTallyStore';
import { isInternalVideoKey, kidsListedSql } from '@al-ummah/shared-types';
import { kickRepairJob, type RepairJobEnv } from './repairs';

/** R2 binding of each kind (live streams share the videos bucket under `livestream:`). */
const BUCKET_FOR_KIND = Object.fromEntries(Object.entries(OWNERSHIP_SOURCES).map(([kind, source]) => [kind, source.bucket])) as Record<OwnershipKind, string>;

export const OWNERSHIP_PAGE_SIZE = 100;
/** Pages one self-heal advances (state persists, so a later heal continues). */
export const OWNERSHIP_HEAL_PAGES = 20;
/** A heal holds its lease this long; concurrent fallbacks do not start another. */
export const OWNERSHIP_HEAL_LEASE_MS = 2 * 60 * 1000;

export interface OwnershipEnv {
  SEARCH_DB?: SearchDb;
  [binding: string]: unknown;
}

function dbOf(env: OwnershipEnv): SearchDb | null {
  return (env?.SEARCH_DB as SearchDb | undefined) ?? null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Entity id stored under an R2 key, or null for nested/internal keys. */
export function ownershipIdForKey(kind: OwnershipKind, key: string): string | null {
  const prefix = OWNERSHIP_SOURCES[kind].prefix;
  if (prefix) {
    if (!key?.startsWith(prefix)) return null;
    key = key.slice(prefix.length);
  }
  if (!key || key.includes('/') || key.includes(':')) return null;
  if (kind === 'video' && isInternalVideoKey(key)) return null;
  return key;
}

// ---------------------------------------------------------------------------
// Completeness marker
// ---------------------------------------------------------------------------

/** The kind's last full pass finished complete (rows may still be marked dirty since). */
export async function hasCompleteMarker(db: SearchDb, kind: OwnershipKind): Promise<boolean> {
  const row = await db.prepare('SELECT value FROM search_meta WHERE key = ?').bind(ownershipCompleteKey(kind)).first<{ value: string }>();
  return !!row;
}

/** Rows of `kind` whose last write failed and are waiting for the heal to re-read them (#859). */
export async function hasDirtyRows(db: SearchDb, kind: OwnershipKind): Promise<boolean> {
  const prefix = ownershipDirtyPrefix(kind);
  const row = await db.prepare('SELECT 1 AS x FROM search_meta WHERE key > ? AND key < ? LIMIT 1').bind(prefix, `${prefix}\u007f`).first<{ x: number }>();
  return !!row;
}

/**
 * Complete = the last full pass was complete and no row has failed a write
 * since. Readers that must not serve a stale row use this. Public lists do not: they read the rows
 * there are (listRead) and check every record they load.
 */
export async function isOwnershipComplete(db: SearchDb, kind: OwnershipKind): Promise<boolean> {
  // One query (it runs on every indexed read): the marker, and no row marked for re-sync
  const prefix = ownershipDirtyPrefix(kind);
  const row = await db.prepare(
    `SELECT EXISTS (SELECT 1 FROM search_meta WHERE key = ?1) AS complete,
            EXISTS (SELECT 1 FROM search_meta WHERE key > ?2 AND key < ?3) AS dirty`,
  ).bind(ownershipCompleteKey(kind), prefix, `${prefix}\u007f`).first<{ complete: number; dirty: number }>();
  return Number(row?.complete) === 1 && Number(row?.dirty) === 0;
}

async function setMeta(db: SearchDb, key: string, value: string, now: number): Promise<void> {
  await db.prepare(
    `INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, value, now).run();
}

/** An index read and whether the index was complete when it was made. */
export interface IndexRead<T> {
  value: T;
  complete: boolean;
}

/**
 * Run `query` whatever the index's state, for readers that have no R2 fallback
 * (Studio's lists): an incomplete index is served with complete: false (and a
 * heal scheduled by the caller) instead of no answer. Null only when SEARCH_DB
 * is unbound or D1 fails.
 */
async function fromIndex<T>(env: OwnershipEnv, kind: OwnershipKind, query: (db: SearchDb) => Promise<T>): Promise<IndexRead<T> | null> {
  const db = dbOf(env);
  if (!db) return null;
  try {
    const [complete, value] = await Promise.all([isOwnershipComplete(db, kind), query(db)]);
    return { value, complete };
  } catch (error) {
    logger.warn('[Ownership] Index query failed', { kind, error: errorText(error) });
    return null;
  }
}

/**
 * Run `query` only when the kind's index is complete. Returns null (caller
 * scans R2) when SEARCH_DB is unbound, the index is incomplete, or D1 fails.
 */
async function whenComplete<T>(env: OwnershipEnv, kind: OwnershipKind, query: (db: SearchDb) => Promise<T>): Promise<T | null> {
  const db = dbOf(env);
  if (!db) return null;
  try {
    if (!(await isOwnershipComplete(db, kind))) return null;
    return await query(db);
  } catch (error) {
    logger.warn('[Ownership] Index query failed, falling back to R2 scan', { kind, error: errorText(error) });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Keyset pages
// ---------------------------------------------------------------------------

/**
 * List orders. Every column is descending (or every one ascending), so a
 * page is a bounded seek in the matching index of migration 0070, however
 * deep (see keysetArms).
 */
export type OwnershipSort = 'latest' | 'oldest' | 'popular' | 'updated' | 'live-first' | 'channel-live';

const SORT_COLUMNS: Record<OwnershipSort, { columns: string[]; direction: 'DESC' | 'ASC' }> = {
  latest: { columns: ['COALESCE(created_at, 0)', 'id'], direction: 'DESC' },
  oldest: { columns: ['COALESCE(created_at, 0)', 'id'], direction: 'ASC' },
  popular: { columns: ['views', 'id'], direction: 'DESC' },
  updated: { columns: ['COALESCE(updated_at, 0)', 'id'], direction: 'DESC' },
  'live-first': { columns: ['is_live', 'COALESCE(created_at, 0)', 'id'], direction: 'DESC' },
  // A channel's Live tab, read from live_stream_metadata (lib/live/channelStreams.ts)
  'channel-live': { columns: ['place', 'at', 'id'], direction: 'ASC' },
};

/** Where a page ended: the sort key values of its last row (the id last). */
export interface KeysetPosition {
  sort: OwnershipSort;
  values: Array<number | string>;
}

export const KEYSET_CURSOR_PREFIX = 'ks:';

/** Opaque, URL-safe cursor of a keyset position. */
export function encodeKeysetCursor(position: KeysetPosition): string {
  const bytes = new TextEncoder().encode(JSON.stringify([position.sort, ...position.values]));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return KEYSET_CURSOR_PREFIX + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The position of a keyset cursor for `sort`, or null (absent, malformed, or of another order). */
export function decodeKeysetCursor(cursor: string | null | undefined, sort: OwnershipSort): KeysetPosition | null {
  if (!cursor?.startsWith(KEYSET_CURSOR_PREFIX)) return null;
  try {
    const b64 = cursor.slice(KEYSET_CURSOR_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, ch => ch.charCodeAt(0)))) as unknown;
    if (!Array.isArray(parsed) || parsed[0] !== sort) return null;
    const values = parsed.slice(1);
    const expected = SORT_COLUMNS[sort].columns.length;
    if (values.length !== expected) return null;
    if (typeof values[expected - 1] !== 'string') return null;
    if (!values.slice(0, -1).every(v => typeof v === 'number' && Number.isFinite(v))) return null;
    return { sort, values };
  } catch {
    return null;
  }
}

/** One keyset page: ids in order, each row's position (continue after any of them), the last one. */
export interface KeysetPage {
  ids: string[];
  positions: KeysetPosition[];
  last: KeysetPosition | null;
  hasMore: boolean;
  /** The index waits for a repair: some rows may be stale or missing */
  incomplete?: true;
  /** Videos: what each row says beside its id (lib/listedVideos.ts) */
  rows?: ListedRows;
}

/** The index row of each listed video, by id. */
export type ListedRows = Map<string, ListedRow>;

/** The version of a video's row in `table`, 0 (unknown) while the row waits for a repair: nothing kept is used then. */
export function repairedVersionSql(table: string): string {
  return `CASE WHEN EXISTS (SELECT 1 FROM index_repairs r WHERE r.entity = 'video' AND r.id = ${table}.id) THEN 0 ELSE ${table}.source_version END`;
}
const PLAIN_LISTED_COLUMNS = 'source_version, views, channel_id';
/** What every list of videos reads of a row. 0 as the version of a video whose row waits for a repair, so its record is read */
const listedColumnsOf = (table: string) => `${repairedVersionSql(table)} AS source_version, views, channel_id`;
const LISTED_COLUMNS = listedColumnsOf(OWNERSHIP_TABLE);
type ListedColumns = { source_version?: unknown; views?: unknown; channel_id?: unknown };
const listedRow = (row: ListedColumns): ListedRow => ({ version: Number(row.source_version) || 0, views: Number(row.views) || 0, channelId: typeof row.channel_id === 'string' && row.channel_id ? row.channel_id : null });

export interface KeysetPageQuery {
  kind: OwnershipKind;
  sort: OwnershipSort;
  limit: number;
  /** Continue after this position (null: the first page). */
  after?: KeysetPosition | null;
  /** Legacy offset cursors (`idx:<n>`) issued before keyset paging. */
  offset?: number;
  /** Extra conditions (AND-ed) and their parameters. */
  where: string[];
  params: unknown[];
}

/**
 * The keyset condition "after `values` in `columns` order", as one condition
 * per arm: arm i fixes the first i columns to the position's values and
 * takes column i past it. Every arm is a full seek of the list's index
 * (equalities, then one range), and the arms cover disjoint, consecutive
 * runs of the order, deepest first. One row-value comparison
 * `(c0, c1) < (?, ?)` would say the same, but SQLite only seeks a row value
 * on plain columns: over the COALESCE(created_at, 0) indexes it seeks
 * `kind = ?` alone and walks every row before the position (a deep page
 * then costs as much as the catalogue).
 */
export function keysetArms(columns: string[], direction: 'DESC' | 'ASC', values: unknown[]): Array<{ where: string; params: unknown[]; orderBy: string }> {
  const op = direction === 'DESC' ? '<' : '>';
  const arms: Array<{ where: string; params: unknown[]; orderBy: string }> = [];
  for (let i = columns.length - 1; i >= 0; i--) {
    const parts = columns.slice(0, i).map(c => `${c} = ?`);
    parts.push(`${columns[i]} ${op} ?`);
    // Only the free columns: SQLite does not treat `COALESCE(...) = ?` as a
    // constant of the order and would sort the arm's rows
    arms.push({ where: parts.join(' AND '), params: values.slice(0, i + 1), orderBy: columns.slice(i).map(c => `${c} ${direction}`).join(', ') });
  }
  return arms;
}

/**
 * One page of rows in `sort` order after `after`. Fetches `limit + 1` so the
 * caller knows if more exist. Rows inserted meanwhile before the position are
 * not repeated, and none after it is skipped.
 *
 * With a position the query is a UNION ALL of keysetArms, each arm limited
 * to `limit + 1` rows in index order: at most columns × (limit + 1) index
 * entries are read whatever the depth. Arms are concatenated in arm order
 * (each one's rows come before every row of the next), so no sort runs.
 */
export async function keysetPage(db: SearchDb, q: KeysetPageQuery): Promise<KeysetPage> {
  const { columns, direction } = SORT_COLUMNS[q.sort];
  const where = [`kind = ?`, ...q.where];
  const params: unknown[] = [q.kind, ...q.params];
  const select = [...columns.map((c, i) => `${c} AS k${i}`), ...(q.kind === 'video' ? [LISTED_COLUMNS] : [])].join(', ');
  const orderBy = columns.map(c => `${c} ${direction}`).join(', ');
  let rowsAll: Array<Record<string, number | string>>;
  if (q.after && q.after.sort === q.sort) {
    const arms = keysetArms(columns, direction, q.after.values);
    const sql = arms.map((arm, i) =>
      `SELECT * FROM (SELECT ${i} AS arm, ${select} FROM ${OWNERSHIP_TABLE} WHERE ${[...where, arm.where].join(' AND ')} ORDER BY ${arm.orderBy} LIMIT ?)`,
    ).join(' UNION ALL ');
    const binds = arms.flatMap(arm => [...params, ...arm.params, q.limit + 1]);
    const { results } = await db.prepare(sql).bind(...binds).all<Record<string, number | string>>();
    // Array sort is stable: arm order, and index order within an arm
    rowsAll = (results ?? []).map((r, n) => ({ r, n })).sort((a, b) => Number(a.r.arm) - Number(b.r.arm) || a.n - b.n).map(x => x.r).slice(0, q.limit + 1);
  } else {
    const offset = q.offset ? Math.max(0, Math.floor(q.offset)) : 0;
    const { results } = await db.prepare(
      `SELECT ${select} FROM ${OWNERSHIP_TABLE} WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ?${offset ? ' OFFSET ?' : ''}`,
    ).bind(...params, q.limit + 1, ...(offset ? [offset] : [])).all<Record<string, number | string>>();
    rowsAll = results ?? [];
  }
  const rows = rowsAll.slice(0, q.limit);
  const positions = rows.map(row => ({ sort: q.sort, values: columns.map((_, i) => (i === columns.length - 1 ? String(row[`k${i}`]) : Number(row[`k${i}`]))) }));
  return {
    ids: rows.map(r => String(r[`k${columns.length - 1}`])),
    positions,
    last: positions[positions.length - 1] ?? null,
    hasMore: rowsAll.length > q.limit,
    ...(q.kind === 'video' ? { rows: new Map(rows.map(row => [String(row[`k${columns.length - 1}`]), listedRow(row)])) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * With `newest`, only that many rows, newest first (a bounded read, SCALABILITY-AUDIT AV-16).
 * Without it no ORDER BY: callers sort the ids (byKey). `ORDER BY id` made D1's planner walk
 * the primary key (kind, id) to skip a sort, reading every row of the kind instead of the
 * owner's few through idx_content_ownership_owner; on QA (2026-11-11) that was ~10k rows per
 * creator lookup and exhausted the database ("D1 DB is overloaded").
 */
function orderAndLimit(newest?: number): string {
  return newest ? 'ORDER BY created_at DESC, id LIMIT ?' : '';
}

/** R2 key order (SQLite's BINARY collation), sorted in the Worker instead of by D1 (see orderAndLimit). */
export function byKey(ids: string[]): string[] {
  return ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Ids of the user's channels that are not deleted or hidden, in R2 key order. */
export function ownedChannelIds(env: OwnershipEnv, userId: string): Promise<string[] | null> {
  return whenComplete(env, 'channel', async db => {
    const { results } = await db.prepare(
      // Suspended channels stay in the owner's list (the endpoint shows them with the notice)
      // No ORDER BY: it made D1 scan every channel (see orderAndLimit)
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel' AND owner_id = ? AND is_deleted = 0 AND (is_hidden = 0 OR is_suspended = 1)`,
    ).bind(userId).all<{ id: string }>();
    return byKey((results ?? []).map(r => r.id));
  });
}

/**
 * Channels where the user holds a per-channel role (admin, editor,
 * moderator), from the channel_access index, by channel id. Callers re-check
 * the role on the R2 record. Same trust rule as the ownership rows: null
 * (scan R2) until the channel pass is complete or when the query fails.
 */
export function memberChannelRoles(env: OwnershipEnv, userId: string): Promise<Array<{ channelId: string; role: string }> | null> {
  return whenComplete(env, 'channel', async db => {
    const { results } = await db.prepare(
      `SELECT channel_id, role FROM ${CHANNEL_ACCESS_TABLE} WHERE user_id = ? ORDER BY channel_id`,
    ).bind(userId).all<{ channel_id: string; role: string }>();
    return (results ?? []).map(r => ({ channelId: r.channel_id, role: r.role }));
  });
}

/**
 * Whose a video's row is, by its channel: on a channel the user owns now, or the user's own where the
 * channel has no row (a personal video, a channel that is gone). A channel's own row follows a move at
 * once, the rows of its videos one by one. Primary key and idx_content_ownership_owner lookups.
 */
const OWN_CHANNELS = `channel_id IN (SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel' AND owner_id = ?)`;
const NO_CHANNEL = `NOT EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} c WHERE c.kind = 'channel' AND c.id = ${OWNERSHIP_TABLE}.channel_id)`;
/** The same for the rows of one channel: asked once, not per row. Binds: channel, user, user, channel. */
const THEIRS_ON_CHANNEL = `(EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} own WHERE own.kind = 'channel' AND own.id = ? AND own.owner_id = ?)
  OR (owner_id = ? AND NOT EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} c WHERE c.kind = 'channel' AND c.id = ?)))`;

/**
 * The index read of a list, whatever the index's state: a big import always leaves some row waiting for its
 * re-sync, and a list must not read the bucket then. The caller loads each record and checks it again, so a
 * stale row is never shown; one that is missing appears once its repair ran. `incomplete`: queue the repair.
 * Null only without an index (a local run); throws IndexUnavailableError when D1 fails.
 */
async function listRead<T extends object>(env: OwnershipEnv, kinds: OwnershipKind[], query: (db: SearchDb) => Promise<T>): Promise<(T & { incomplete?: true }) | null> {
  const db = dbOf(env);
  if (!db) return null;
  try {
    const [value, ...complete] = await Promise.all([query(db), ...kinds.map(kind => isOwnershipComplete(db, kind))]);
    return complete.every(Boolean) ? value : { ...value, incomplete: true };
  } catch (error) {
    logger.error('[Ownership] The index of a list cannot be read', { kinds, error: errorText(error) });
    throw new IndexUnavailableError();
  }
}

/**
 * Ids of the not-deleted videos with one of these upload statuses (idx_content_ownership_upload_created).
 * Rows waiting for a repair do not matter to its caller, a sweep that comes back; null until the first
 * full pass is complete, without an index, or when D1 fails.
 */
export async function unfinishedUploadIds(env: OwnershipEnv, statuses: string[]): Promise<string[] | null> {
  const db = dbOf(env);
  if (!db) return null;
  try {
    if (!(await hasCompleteMarker(db, 'video'))) return null;
    const { results } = await db.prepare(
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND upload_status IN (${statuses.map(() => '?').join(', ')}) AND is_deleted = 0`,
    ).bind(...statuses).all<{ id: string }>();
    return byKey((results ?? []).map(r => r.id));
  } catch (error) {
    logger.warn('[Ownership] Index query failed, falling back to R2 scan', { kind: 'video', error: errorText(error) });
    return null;
  }
}

/** Which of `ids` have a video row, deleted ones included. Throws when D1 fails. */
export async function videoIdsInIndex(env: OwnershipEnv, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const db = dbOf(env);
  if (!db) return found;
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 90) {
    const some = unique.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id IN (${some.map(() => '?').join(', ')})`).bind(...some).all<{ id: string }>();
    for (const row of results ?? []) found.add(row.id);
  }
  return found;
}

/** What the index says of a playlist's video: enough to sort by it, and which version of the record it is from. */
export interface PlaylistVideoRow extends ListedRow {
  /** What the automatic orders compare; null for a removed video (it sorts last) */
  sort: PlaylistSortVideo | null;
}

/**
 * The index rows of `ids`. Left out, so that the caller reads the record: a video without a row, one whose row waits for
 * a repair, and one written before the title column. Empty without an index or when D1 fails; never throws.
 */
export async function playlistVideoRows(env: OwnershipEnv, ids: readonly string[]): Promise<Map<string, PlaylistVideoRow>> {
  const rows = new Map<string, PlaylistVideoRow>();
  const db = dbOf(env);
  if (!db || !ids.length) return rows;
  try {
    // One JSON parameter: a playlist holds more videos than D1 takes parameters
    const { results } = await db.prepare(
      `SELECT id, ${PLAIN_LISTED_COLUMNS}, admin_title, created_at, duration, is_deleted, is_hidden FROM ${OWNERSHIP_TABLE} o
       WHERE kind = 'video' AND id IN (SELECT value FROM json_each(?1)) AND admin_cols > 0
         AND NOT EXISTS (SELECT 1 FROM index_repairs r WHERE r.entity = 'video' AND r.id = o.id)
         AND NOT EXISTS (SELECT 1 FROM search_meta m WHERE m.key = ?2 || o.id)`,
    ).bind(JSON.stringify(ids), ownershipDirtyPrefix('video')).all<ListedColumns & { id: string; admin_title: string | null; created_at: number | null; duration: number | null; is_deleted: number; is_hidden: number }>();
    for (const row of results ?? []) {
      const listed = listedRow(row);
      rows.set(row.id, {
        ...listed,
        sort: row.is_deleted || row.is_hidden ? null : {
          title: row.admin_title,
          // The publish date, else the upload's (projectOwnership)
          publishedAt: row.created_at === null ? null : new Date(row.created_at).toISOString(),
          views: listed.views,
          duration: row.duration,
        },
      });
    }
  } catch (error) {
    rows.clear();
    logger.warn("[Ownership] A playlist's rows cannot be read; its videos are read instead", { videos: ids.length, error: errorText(error) });
  }
  return rows;
}

/**
 * Whether the index names the user as owner of any channel or video (deleted ones included) or as a
 * member of any channel: whether a public list can hold more for them than for a visitor. A few index
 * seeks. True when it cannot say (no index or an incomplete one, D1 failed).
 */
export async function mayManageContent(env: OwnershipEnv, userId: string): Promise<boolean> {
  const db = dbOf(env);
  if (!db) return true;
  try {
    const [row, ...complete] = await Promise.all([
      db.prepare(
        `SELECT EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel' AND owner_id = ?1)
             OR EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND owner_id = ?1)
             OR EXISTS (SELECT 1 FROM ${CHANNEL_ACCESS_TABLE} WHERE user_id = ?1) AS manages`,
      ).bind(userId).first<{ manages: number }>(),
      isOwnershipComplete(db, 'channel'),
      isOwnershipComplete(db, 'video'),
    ]);
    // An index still being filled may not have their channel yet
    if (complete.includes(false)) return true;
    return Number(row?.manages ?? 1) !== 0;
  } catch (error) {
    logger.warn('[Ownership] Index query failed', { error: errorText(error) });
    return true;
  }
}

/** Lists with a user's own private videos read both kinds: whose a video is, is its channel's row (checked again on the record). */
function videoListRead<T extends object>(env: OwnershipEnv, query: ChannelVideoQuery, read: (db: SearchDb) => Promise<T>): Promise<(T & { incomplete?: true }) | null> {
  return listRead(env, typeof query.privateFor === 'string' ? ['channel', 'video'] : ['video'], read);
}

/** Ids of the user's not-deleted videos by the channels they own now (see OWN_CHANNELS), moderation-hidden ones included; newest first with `newest`. */
export async function ownVideoIds(env: OwnershipEnv, userId: string, opts: { newest?: number; channelId?: string; scheduled?: boolean; scheduleStatus?: string } = {}): Promise<string[] | null> {
  return whenComplete(env, 'channel', () => whenComplete(env, 'video', async db => {
    const filter = ['is_deleted = 0'];
    const binds: unknown[] = [];
    if (opts.scheduled) filter.push('schedule_status IS NOT NULL');
    if (opts.channelId) { filter.push('channel_id = ?'); binds.push(opts.channelId); }
    if (opts.scheduleStatus) { filter.push('schedule_status = ?'); binds.push(opts.scheduleStatus); }
    const rest = filter.join(' AND ');
    const { results } = await db.prepare(
      `SELECT id FROM (
         SELECT id, created_at FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND ${OWN_CHANNELS} AND ${rest}
         UNION ALL
         SELECT id, created_at FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND owner_id = ? AND ${NO_CHANNEL} AND ${rest}
       ) ${opts.newest ? 'ORDER BY created_at DESC, id DESC LIMIT ?' : ''}`,
    ).bind(userId, ...binds, userId, ...binds, ...(opts.newest ? [opts.newest] : [])).all<{ id: string }>();
    const ids = (results ?? []).map(r => r.id);
    return opts.newest ? ids : byKey(ids);
  }));
}

/**
 * Ids of the not-deleted videos on `channelIds`, and of the user's in no channel, moderation-hidden
 * ones included: owner-only views such as analytics still count them.
 */
export async function ownedVideoIds(env: OwnershipEnv, userId: string, channelIds: string[]): Promise<string[] | null> {
  return (await ownedVideoRows(env, userId, channelIds))?.map(row => row.id) ?? null;
}

/** A video as the index has it: which version of the record its row was written from (0: unknown), and its views now. */
export interface OwnedVideoRow {
  id: string;
  version: number;
  views: number;
}

/** The rows of `ownedVideoIds`, in the same order. */
export function ownedVideoRows(env: OwnershipEnv, userId: string, channelIds: string[]): Promise<OwnedVideoRow[] | null> {
  return whenComplete(env, 'video', async db => {
    const rows = new Map<string, OwnedVideoRow>();
    const add = (results: OwnedVideoRow[] | undefined) => {
      for (const { id, version, views } of results ?? []) rows.set(id, { id, version: Number(version) || 0, views: Number(views) || 0 });
    };
    const select = `SELECT id, ${repairedVersionSql(OWNERSHIP_TABLE)} AS version, views FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND`;
    add((await db.prepare(`${select} owner_id = ? AND channel_id IS NULL AND is_deleted = 0`).bind(userId).all<OwnedVideoRow>()).results);
    // By the channel, whoever its rows name (idx_content_ownership_channel)
    for (let i = 0; i < channelIds.length; i += 90) {
      const some = channelIds.slice(i, i + 90);
      add((await db.prepare(`${select} channel_id IN (${some.map(() => '?').join(', ')}) AND is_deleted = 0`).bind(...some).all<OwnedVideoRow>()).results);
    }
    return byKey([...rows.keys()]).map(id => rows.get(id)!);
  });
}

/** Ids of the user's not-deleted records of one kind, moderation-hidden ones included. */
export function ownerContentIds(env: OwnershipEnv, kind: OwnershipKind, userId: string, newest?: number): Promise<string[] | null> {
  return whenComplete(env, kind, async db => {
    const { results } = await db.prepare(
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = ? AND owner_id = ? AND is_deleted = 0 ${orderAndLimit(newest)}`,
    ).bind(kind, userId, ...(newest ? [newest] : [])).all<{ id: string }>();
    const ids = (results ?? []).map(r => r.id);
    return newest ? ids : byKey(ids);
  });
}

/**
 * Ids of the user's not-deleted videos that carry a schedule (optionally of
 * one channel and one schedule status): the scheduled-videos list without a
 * bucket scan (SCALABILITY-AUDIT AV-16).
 */
export function ownerScheduledVideoIds(env: OwnershipEnv, userId: string, filter: { channelId?: string; status?: string } = {}): Promise<string[] | null> {
  return ownVideoIds(env, userId, { scheduled: true, channelId: filter.channelId, scheduleStatus: filter.status });
}

/** Video totals from the ownership index for the metrics endpoint, or null when it is not usable. */
export function ownershipVideoTotals(env: OwnershipEnv): Promise<{ total: number; public: number; views: number } | null> {
  return whenComplete(env, 'video', async db => {
    const row = await db.prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(is_public), 0) AS public, COALESCE(SUM(views), 0) AS views FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND is_deleted = 0`,
    ).first<{ total: number; public: number; views: number }>();
    return { total: Number(row?.total ?? 0), public: Number(row?.public ?? 0), views: Number(row?.views ?? 0) };
  });
}

export type ChannelVideoSort = 'latest' | 'popular' | 'oldest';

// The bare column, not COALESCE(created_at, 0): SQLite sorts NULL lowest, so the
// order is the same, and (kind, created_at) / (kind, channel_id, created_at) can
// serve it and stop at LIMIT instead of reading and sorting every video row,
// which the catalogue-wide list would do on every home page load.
const CHANNEL_VIDEO_ORDER: Record<ChannelVideoSort, string> = {
  latest: 'created_at DESC, id',
  popular: 'views DESC, id',
  oldest: 'created_at ASC, id',
};

export interface ChannelVideoQuery {
  sort: ChannelVideoSort;
  /** Legacy offset (`idx:<n>` cursors); ignored when `after` is set. */
  offset?: number;
  /** Continue after this keyset position. */
  after?: KeysetPosition | null;
  limit: number;
  /**
   * Which private videos are included: `true` all of them (channel owner),
   * a user id only those that user created, `false`/null none.
   */
  privateFor: boolean | string | null;
  /** Exclude live streams and Shorts (channel Home sections; rule: shared-types video-format.ts). */
  longFormOnly?: boolean;
  /** Only Shorts, not live (channel "Shorts" tab; rule: shared-types video-format.ts). */
  shortsOnly?: boolean;
  /** Exclude Shorts, keep long-form and live (the channel "Videos" tab, the playlist picker's "Videos" filter). */
  notShort?: boolean;
  /** Only public (`true`) or only private (`false`) videos. */
  isPublic?: boolean;
  /** Only live streams. */
  liveOnly?: boolean;
  /** Exclude live streams, keep long-form and Shorts (channel Home sections without a Shorts section). */
  notLive?: boolean;
  /** Only this category. */
  category?: string;
  /**
   * Title search (normalizeSearchText form): videos with a title that contains it, and rows written before videos
   * had a search_text (NULL until the next ownership pass; the caller checks the titles of what it loads).
   */
  search?: string | null;
}

/** ChannelVideoQuery.search: instr, not LIKE, so a sign in the text is never a wildcard. */
const TITLE_CONTAINS = '(search_text IS NULL OR instr(search_text, ?) > 0)';

/**
 * The index form of lib/visibility.ts isVideoReady: no upload status (older
 * videos) or ready. Every public list and count uses it.
 */
export const READY_SQL = "(upload_status IS NULL OR upload_status = 'ready')";

/** In a kids category other people see only the videos found suitable for young children (kids-check.ts). */
const ownKidsListed = (category: string | undefined) => {
  const kids = kidsListedSql(category, 'k.kids');
  return kids ? ` AND EXISTS (SELECT 1 FROM search_videos k WHERE k.id = ${OWNERSHIP_TABLE}.id AND ${kids})` : '';
};

/**
 * The index form of lib/visibility.ts isVideoListedFor plus the list filters:
 * never deleted or hidden; private, scheduled and not-ready videos only for
 * `privateFor` (see ChannelVideoQuery).
 */
function videoListFilters(channelId: string, query: ChannelVideoQuery): { where: string[]; params: unknown[] } {
  const where = ['channel_id = ?', 'is_deleted = 0', 'is_hidden = 0'];
  const params: unknown[] = [channelId];
  if (query.longFormOnly) where.push('is_live = 0', 'is_short = 0');
  if (query.shortsOnly) where.push('is_live = 0', 'is_short = 1');
  if (query.notShort) where.push('is_short = 0');
  if (query.liveOnly) where.push('is_live = 1');
  if (query.notLive) where.push('is_live = 0');
  if (query.isPublic !== undefined) where.push(query.isPublic ? 'is_public = 1' : 'is_public = 0');
  if (query.category) {
    where.push('category = ?');
    params.push(query.category);
  }
  if (query.search) {
    where.push(TITLE_CONTAINS);
    params.push(query.search);
  }
  // Public, ready and not waiting for a scheduled publish, unless the viewer may see it
  const PUBLIC = `(is_public = 1 AND ${READY_SQL} AND (schedule_status IS NULL OR schedule_status NOT IN ('scheduled', 'publishing'))${ownKidsListed(query.category)})`;
  if (typeof query.privateFor === 'string') {
    where.push(`(${PUBLIC} OR ${THEIRS_ON_CHANNEL})`);
    params.push(channelId, query.privateFor, query.privateFor, channelId);
  } else if (!query.privateFor) {
    where.push(PUBLIC);
  }
  return { where, params };
}

/**
 * One page of one channel's videos from the index, by keyset position.
 * Fetches `limit + 1` ids so the caller knows if more exist; `last` is the
 * keyset position to continue after. The catalogue-wide list (no channel)
 * keeps channelVideoIds: the home feed and trending belong to discovery
 * (lib/ranking, discovery rails), which has its own keyset feeds.
 */
export function videoListIds(
  env: OwnershipEnv,
  channelId: string,
  query: ChannelVideoQuery,
): Promise<KeysetPage | null> {
  if (!(query.limit >= 1) || !((query.offset ?? 0) >= 0)) {
    return Promise.reject(new Error(`videoListIds: invalid page (limit ${query.limit}, offset ${query.offset})`));
  }
  const sort: OwnershipSort = query.sort === 'popular' ? 'popular' : query.sort === 'oldest' ? 'oldest' : 'latest';
  return videoListRead(env, query, async db => {
    const { where, params } = videoListFilters(channelId, query);
    return keysetPage(db, { kind: 'video', sort, limit: query.limit, after: query.after, offset: query.offset, where, params });
  });
}

/**
 * One page of a channel's videos from the index (never deleted or hidden), or
 * of every channel's when `channelId` is null (the catalogue-wide list).
 * Fetches `limit + 1` ids so the caller knows if more exist.
 */
export function channelVideoIds(
  env: OwnershipEnv,
  channelId: string | null,
  query: ChannelVideoQuery,
): Promise<{ ids: string[]; hasMore: boolean; incomplete?: true; rows: ListedRows } | null> {
  if (!(query.limit >= 1) || !((query.offset ?? 0) >= 0)) {
    return Promise.reject(new Error(`channelVideoIds: invalid page (limit ${query.limit}, offset ${query.offset})`));
  }
  const pageOf = (results: ({ id: string } & ListedColumns)[] | undefined) => {
    const page = (results ?? []).slice(0, query.limit);
    return { ids: page.map(r => r.id), hasMore: (results ?? []).length > query.limit, rows: new Map(page.map(r => [r.id, listedRow(r)])) };
  };
  return videoListRead(env, query, async db => {
    const order = CHANNEL_VIDEO_ORDER[query.sort] ?? CHANNEL_VIDEO_ORDER.latest;
    const where = [`kind = 'video'`, 'is_deleted = 0', 'is_hidden = 0'];
    const params: unknown[] = [];
    if (channelId !== null) {
      where.push('channel_id = ?');
      params.push(channelId);
    }
    if (query.longFormOnly) {
      where.push('is_live = 0', 'is_short = 0');
    }
    if (query.shortsOnly) {
      where.push('is_live = 0', 'is_short = 1');
    }
    if (query.notShort) where.push('is_short = 0');
    if (query.liveOnly) where.push('is_live = 1');
    if (query.notLive) where.push('is_live = 0');
    if (query.isPublic !== undefined) where.push(query.isPublic ? 'is_public = 1' : 'is_public = 0');
    if (query.category) {
      where.push('category = ?');
      params.push(query.category);
    }
    if (query.search) {
      where.push(TITLE_CONTAINS);
      params.push(query.search);
    }
    // Videos still uploading/processing (or failed) are listed only to their
    // owner: the playlist does not exist yet (2026-11-10 incident)
    const PUBLIC = `(is_public = 1 AND ${READY_SQL}${ownKidsListed(query.category)})`;
    if (typeof query.privateFor === 'string' && channelId === null) {
      // Every channel's: what is public in list order, and only then the caller's own rest by their
      // channels, and by their rows where there is no channel (never the whole index, row by row)
      const base = where.join(' AND ');
      const end = query.limit + 1 + (query.offset ?? 0);
      // The caller's by index: for an order by date the planner would walk every row in date order instead
      const arm = (condition: string, index = '') => `SELECT * FROM (SELECT id, created_at, ${PLAIN_LISTED_COLUMNS} FROM ${OWNERSHIP_TABLE}${index && ` INDEXED BY ${index}`} WHERE ${base} AND ${condition} ORDER BY ${order} LIMIT ?)`;
      const arms = [
        arm(`${OWN_CHANNELS} AND NOT ${PUBLIC}`, 'idx_content_ownership_channel'),
        arm(`owner_id = ? AND ${NO_CHANNEL} AND NOT ${PUBLIC}`, 'idx_content_ownership_owner'),
      ];
      const binds: unknown[] = [...params, query.privateFor, end, ...params, query.privateFor, end];
      // Private ones only: nothing public to walk
      if (query.isPublic !== false) {
        arms.unshift(arm(PUBLIC));
        binds.unshift(...params, end);
      }
      // The repairs are asked for here, for the rows that can be on the page; in an arm it would be for all the caller has
      const { results } = await db.prepare(
        `SELECT id, ${listedColumnsOf('listed')} FROM (${arms.join(' UNION ALL ')}) listed ORDER BY ${order} LIMIT ? OFFSET ?`,
      ).bind(...binds, query.limit + 1, query.offset ?? 0).all<{ id: string } & ListedColumns>();
      return pageOf(results);
    }
    if (typeof query.privateFor === 'string') {
      where.push(`(${PUBLIC} OR ${THEIRS_ON_CHANNEL})`);
      params.push(channelId, query.privateFor, query.privateFor, channelId);
    } else if (!query.privateFor) {
      where.push(PUBLIC);
    }
    const { results } = await db.prepare(
      `SELECT id, ${LISTED_COLUMNS} FROM ${OWNERSHIP_TABLE} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ).bind(...params, query.limit + 1, query.offset ?? 0).all<{ id: string } & ListedColumns>();
    return pageOf(results);
  });
}

export interface PlaylistListQuery {
  /** One channel's playlists, or every channel's (null). */
  channelId: string | null;
  sort: 'latest' | 'updated';
  limit: number;
  after?: KeysetPosition | null;
  /** Legacy offset cursor (first read only) */
  offset?: number;
  /** Private playlists: `true` every one (the channel's managers), a user id theirs and those on their channels, null none. */
  privateFor: boolean | string | null;
  /** A user's personal playlists (made without a channel; channelId must be null): idx_content_ownership_owner_updated. */
  ownerId?: string | null;
  /**
   * Title search (normalizeTitleQuery form): rows whose names contain it, and rows written before
   * search_text existed (NULL until the playlist ownership rebuild; the caller checks those on load).
   */
  search?: string | null;
}

/** One page of playlists from the index (never deleted, hidden or system playlists such as Watch later). */
export function playlistListIds(env: OwnershipEnv, query: PlaylistListQuery): Promise<KeysetPage | null> {
  return listRead(env, ['playlist'], async db => {
    const where = ['is_deleted = 0', 'is_hidden = 0', "(status IS NULL OR status <> 'system')"];
    const params: unknown[] = [];
    if (query.channelId) {
      where.unshift('channel_id = ?');
      params.push(query.channelId);
    } else if (query.ownerId) {
      // The literal kind lets SQLite use the partial index (kind = 'playlist') of migration 0154
      where.unshift("kind = 'playlist'", 'owner_id = ?', 'channel_id IS NULL');
      params.push(query.ownerId);
    }
    if (query.search) {
      where.push(TITLE_CONTAINS);
      params.push(query.search);
    }
    if (typeof query.privateFor === 'string') {
      // Theirs by the record, or on a channel of theirs (the reader checks the live channel)
      where.push(`(is_public = 1 OR owner_id = ? OR channel_id IN (SELECT own.id FROM ${OWNERSHIP_TABLE} own WHERE own.kind = 'channel' AND own.owner_id = ?))`);
      params.push(query.privateFor, query.privateFor);
    } else if (!query.privateFor) {
      where.push('is_public = 1');
    }
    return keysetPage(db, { kind: 'playlist', sort: query.sort, limit: query.limit, after: query.after, offset: query.offset, where, params });
  });
}

export interface StreamListQuery {
  channelId: string | null;
  status?: string;
  /** Live streams or premieres only (the upcoming model, wiki E17 §5.1) */
  kind?: LiveStreamKind;
  /** Streams with this event tag only */
  eventType?: LiveEventType;
  limit: number;
  after?: KeysetPosition | null;
  /** Legacy offset cursor (first read only) */
  offset?: number;
  /** Private and moderation-hidden streams are listed to their owner only (null: none). */
  viewerId: string | null;
  /** The viewer holds live.manage on `channelId`: every stream of that channel, as its owner sees them. */
  manageChannel?: boolean;
  /** Streams of these channels only */
  channelIds?: readonly string[];
}

/** One page of live streams, live ones first, then newest (the order the Live list always had). */
export function streamListIds(env: OwnershipEnv, query: StreamListQuery): Promise<KeysetPage | null> {
  return listRead(env, ['stream'], async db => {
    const where = ['is_deleted = 0'];
    const params: unknown[] = [];
    if (query.channelId) {
      where.unshift('channel_id = ?');
      params.push(query.channelId);
    }
    if (query.status) {
      where.push('status = ?');
      params.push(query.status);
    }
    if (query.channelIds) {
      where.push('channel_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(query.channelIds));
    }
    // Tagged streams and premieres are the few: their ids come from the model's own index.
    // Live streams are nearly all: each row of the page is checked by primary key.
    if (query.eventType) {
      where.push(`id IN (SELECT stream_id FROM ${LIVE_METADATA_TABLE} WHERE event_type = ?)`);
      params.push(query.eventType);
    }
    if (query.kind === 'premiere') where.push(`id IN (SELECT stream_id FROM ${LIVE_METADATA_TABLE} WHERE premiere_video_id IS NOT NULL)`);
    else if (query.kind === 'live') where.push(`NOT EXISTS (SELECT 1 FROM ${LIVE_METADATA_TABLE} m WHERE m.stream_id = ${OWNERSHIP_TABLE}.id AND m.kind = 'premiere')`);
    if (query.manageChannel && query.channelId) {
      // A channel manager (docs/specs/CHANNEL-ROLES.md) sees the channel's streams as the owner does
    } else if (query.viewerId) {
      where.push(`((is_public = 1 AND is_hidden = 0) OR owner_id = ? OR channel_id IN (SELECT own.id FROM ${OWNERSHIP_TABLE} own WHERE own.kind = 'channel' AND own.owner_id = ?))`);
      params.push(query.viewerId, query.viewerId);
    } else {
      where.push('is_public = 1', 'is_hidden = 0');
    }
    return keysetPage(db, { kind: 'stream', sort: 'live-first', limit: query.limit, after: query.after, offset: query.offset, where, params });
  });
}

/** Ids of every not-deleted, not-hidden video of the given channels. */
export function channelsVideoIds(env: OwnershipEnv, channelIds: string[], newest?: number): Promise<{ ids: string[]; incomplete?: true } | null> {
  return listRead(env, ['video'], async db => {
    if (!channelIds.length) return { ids: [] };
    const placeholders = channelIds.map(() => '?').join(', ');
    const { results } = await db.prepare(
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND channel_id IN (${placeholders}) AND is_deleted = 0 AND is_hidden = 0 ${orderAndLimit(newest)}`,
    ).bind(...channelIds, ...(newest ? [newest] : [])).all<{ id: string }>();
    return { ids: (results ?? []).map(r => r.id) };
  });
}

/**
 * Public, published long-form videos and Shorts of a channel (the channel page's
 * Videos and Shorts tabs as a visitor sees them; same rules as channelVideoIds
 * for a visitor). Its live streams: lib/live/channelStreams.ts. One indexed range read of the channel's rows
 * (idx_content_ownership_channel); null while the index is incomplete.
 */
export function channelFormatCountsFromIndex(env: OwnershipEnv, channelId: string): Promise<{ videos: number; shorts: number } | null> {
  return whenComplete(env, 'video', async db => {
    const row = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN is_short = 0 THEN 1 ELSE 0 END), 0) AS videos,
              COALESCE(SUM(CASE WHEN is_short = 1 THEN 1 ELSE 0 END), 0) AS shorts
       FROM ${OWNERSHIP_TABLE}
       WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND is_hidden = 0 AND is_public = 1 AND ${READY_SQL}
         AND (schedule_status IS NULL OR schedule_status = 'published')`,
    ).bind(channelId).first<{ videos: number; shorts: number }>();
    return { videos: Number(row?.videos) || 0, shorts: Number(row?.shorts) || 0 };
  });
}

/**
 * Public published video count and view sum of a channel (same rules as
 * computeChannelTotals). Views are the rows' `views`: written from the video
 * object on every write of it, and raised between writes by the view counter
 * after each flush (websocket-server view-counter.ts syncs the index). View
 * increments are not object writes that pass through here: before that sync
 * the sum lagged until the video was next edited or reconciled.
 */
export function channelTotalsFromIndex(env: OwnershipEnv, channelId: string): Promise<{ totalViews: number; videosCount: number; partial: boolean } | null> {
  return fromIndex(env, 'video', async db => {
    const row = await db.prepare(
      `SELECT COUNT(*) AS videos, COALESCE(SUM(views), 0) AS views FROM ${OWNERSHIP_TABLE}
       WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 AND is_hidden = 0 AND is_public = 1 AND ${READY_SQL}
         AND (schedule_status IS NULL OR schedule_status = 'published')`,
    ).bind(channelId).first<{ videos: number; views: number }>();
    return { totalViews: Number(row?.views) || 0, videosCount: Number(row?.videos) || 0 };
  }).then(read => (read ? { ...read.value, partial: !read.complete } : null));
}

/**
 * Public published video counts of several channels in one query (same rule
 * as channelTotalsFromIndex). Channels with no such video map to 0. Null when
 * the index is unavailable or incomplete (callers keep the stored count).
 */
export function channelVideoCountsFromIndex(env: OwnershipEnv, channelIds: string[]): Promise<Map<string, number> | null> {
  const ids = [...new Set(channelIds.filter(Boolean))];
  if (!ids.length) return Promise.resolve(new Map());
  return whenComplete(env, 'video', async db => {
    const counts = new Map<string, number>(ids.map(id => [id, 0]));
    // D1 caps bound parameters per statement; stay well under it
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const placeholders = chunk.map(() => '?').join(', ');
      const { results } = await db.prepare(
        `SELECT channel_id, COUNT(*) AS videos FROM ${OWNERSHIP_TABLE}
         WHERE kind = 'video' AND channel_id IN (${placeholders}) AND is_deleted = 0 AND is_hidden = 0 AND is_public = 1 AND ${READY_SQL}
           AND (schedule_status IS NULL OR schedule_status = 'published')
         GROUP BY channel_id`,
      ).bind(...chunk).all<{ channel_id: string; videos: number }>();
      for (const row of results ?? []) counts.set(row.channel_id, Number(row.videos) || 0);
    }
    return counts;
  });
}

// ---------------------------------------------------------------------------
// Rebuild pass
// ---------------------------------------------------------------------------

export interface OwnershipPageResult {
  kind: OwnershipKind;
  /** Entity keys listed on the page (removed ones included) */
  scanned: number;
  upserted: number;
  removed: number;
  failed: number;
  /**
   * Listed objects that exist but whose write was refused (a tombstone newer
   * than the object): queued for repair by the pass. Objects that are not
   * this entity (projectOwnership is null: other JSON under an entity-like
   * key) are not counted; they have no row to miss.
   */
  skipped: number;
  /** Ids of skipped and failed objects (at most OWNERSHIP_DRIFT_SAMPLE) */
  problemIds: string[];
  /** Ids of every refused object on the page (the pass queues each for repair) */
  refusedIds: string[];
  /** Ids of every object the page could not read (queued for repair) */
  failedIds: string[];
  /** Listed objects that are not this entity (no row expected) */
  unindexable: number;
  nextCursor: string | null;
  done: boolean;
}

/** Bound parameters per verification query (D1 allows 100). */
const VERIFY_CHUNK = 90;

/**
 * Write ownership rows for one page of the bucket.
 *
 * Every object read is recorded as seen (indexed_at = now): rewritten when
 * its version is not older than the row's, otherwise the newer row is kept
 * and only marked seen. Without that mark the pass's prune deleted rows whose
 * stored version was ahead of the object's R2 `uploaded` time (rows written
 * by a write path that stamped a later clock: 2026-11-10, 345 videos and a
 * channel vanished from every list). The page then reads back which listed
 * objects have a row seen now; the rest are counted as skipped.
 */
export async function backfillOwnershipPage(
  env: OwnershipEnv,
  kind: OwnershipKind,
  options: { cursor?: string | null; limit?: number; now?: number } = {},
): Promise<OwnershipPageResult> {
  const db = dbOf(env);
  const bucket = env[BUCKET_FOR_KIND[kind]] as R2Bucket | undefined;
  if (!db || !bucket) throw new Error(`Ownership backfill unavailable: missing ${db ? BUCKET_FOR_KIND[kind] : 'SEARCH_DB'} binding`);
  const now = options.now ?? Date.now();
  const limit = Math.min(Math.max(Math.floor(options.limit ?? OWNERSHIP_PAGE_SIZE), 1), 1000);
  const prefix = OWNERSHIP_SOURCES[kind].prefix;
  const page = await bucket.list({ limit, ...(prefix ? { prefix } : {}), ...(options.cursor ? { cursor: options.cursor } : {}) });

  let scanned = 0;
  let failed = 0;
  let removed = 0;
  const statements: SearchStatement[] = [];
  /** Ids that must have a row seen by this page once the writes are applied */
  const expected: string[] = [];
  const unindexable: string[] = [];
  const failedIds: string[] = [];
  // Channel analytics' copy of each video (lib/videoTallies.ts): the pass reads the record anyway
  const keepTally = kind === 'video'
    ? await tallyPass(db, page.objects.map(object => ownershipIdForKey(kind, object.key)).filter((id): id is string => !!id), now)
    : null;
  await Promise.all(page.objects.map(async object => {
    const id = ownershipIdForKey(kind, object.key);
    if (!id) return;
    scanned++;
    try {
      const stored = await bucket.get(object.key);
      const value = stored ? await stored.json<Record<string, unknown>>() : null;
      if (!value) {
        // Gone between list and get: a delete as of now (PR-8 order guard)
        statements.push(tombstoneStatement(db, ownershipTombstone(kind), id, now), ownershipDeleteStatement(db, kind, id, now));
        if (kind === 'channel') statements.push(...channelAccessStatements(db, id, null, now));
        if (kind === 'stream') statements.push(...liveMetadataStatements(db, id, null, now));
        removed++;
        return;
      }
      const row = projectOwnership(kind, id, value);
      if (!row) {
        unindexable.push(id);
        return;
      }
      // Version = when this copy was written, so a newer write made meanwhile is kept
      const version = r2Version(stored) ?? 0;
      statements.push(ownershipUpsertStatement(db, row, now, version), ownershipSeenStatement(db, kind, id, now));
      expected.push(id);
      const tally = keepTally?.(id, value, version);
      if (tally) statements.push(tally);
      // The channel's role rows (channel_access) are rebuilt with it
      if (kind === 'channel') statements.push(...channelAccessStatements(db, id, value, version));
      // A live stream's upcoming-model row (wiki E17 §4.1), same version and guards
      if (kind === 'stream') statements.push(...liveMetadataStatements(db, id, value, version));
      // Admin comment list: rewritten only when the video's comments changed
      if (kind === 'video') await syncCommentIndex(db, id, value);
    } catch (error) {
      failed++;
      failedIds.push(id);
      logger.warn('[Ownership] Failed to read object during backfill', { kind, key: object.key, error: errorText(error) });
    }
  }));
  for (let i = 0; i < statements.length; i += 50) {
    await db.batch(statements.slice(i, i + 50));
  }
  // Read back: every listed object that exists must now have a row seen by this page
  const seen = new Set<string>();
  for (let i = 0; i < expected.length; i += VERIFY_CHUNK) {
    const chunk = expected.slice(i, i + VERIFY_CHUNK);
    const { results } = await db.prepare(
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = ? AND indexed_at >= ? AND id IN (${chunk.map(() => '?').join(', ')})`,
    ).bind(kind, now, ...chunk).all<{ id: string }>();
    for (const r of results ?? []) seen.add(r.id);
  }
  let refused = expected.filter(id => !seen.has(id));
  // A row refused because the object was deleted while the page ran (tombstoned, and gone from R2
  // now) is a delete, not a gap: counted as skipped it kept every pass on a busy index from marking
  // the kind complete (QA 2026-11-11: two videos deleted by E2E cleanup mid-pass). A tombstone over
  // an object that is still stored stays a skip: that is drift.
  if (refused.length) {
    const tombstoned: string[] = [];
    for (let i = 0; i < refused.length; i += VERIFY_CHUNK) {
      const chunk = refused.slice(i, i + VERIFY_CHUNK);
      const { results } = await db.prepare(
        `SELECT id FROM search_tombstones WHERE entity = ? AND id IN (${chunk.map(() => '?').join(', ')})`,
      ).bind(ownershipTombstone(kind), ...chunk).all<{ id: string }>();
      for (const r of results ?? []) tombstoned.push(r.id);
    }
    const deleted = new Set<string>();
    await Promise.all(tombstoned.map(async id => {
      if (!(await bucket.head(ownershipObjectKey(kind, id)))) deleted.add(id);
    }));
    removed += deleted.size;
    refused = refused.filter(id => !deleted.has(id));
  }
  const skippedIds = [...unindexable, ...refused];
  if (skippedIds.length) {
    logger.warn('[Ownership] Listed objects not indexed', { kind, unindexable: unindexable.slice(0, 5), refused: refused.slice(0, 5), count: skippedIds.length });
  }
  const nextCursor = page.truncated ? (page as { cursor?: string }).cursor ?? null : null;
  return {
    kind,
    scanned,
    upserted: seen.size,
    removed,
    failed,
    skipped: refused.length,
    problemIds: [...refused, ...failedIds].sort().slice(0, OWNERSHIP_DRIFT_SAMPLE),
    refusedIds: refused,
    failedIds,
    unindexable: unindexable.length,
    nextCursor,
    done: !nextCursor,
  };
}

/** Marks an existing row seen when the upsert kept it because it is newer than the object read. */
function ownershipSeenStatement(db: SearchDb, kind: OwnershipKind, id: string, now: number): SearchStatement {
  return db.prepare(`UPDATE ${OWNERSHIP_TABLE} SET indexed_at = ? WHERE kind = ? AND id = ? AND indexed_at < ?`).bind(now, kind, id, now);
}

interface PassState {
  cursor: string | null;
  startedAt: number;
  failed: number;
  /** Absent in state saved by older builds (counted from then on) */
  skipped?: number;
  /** Objects listed and still stored (scanned minus removed) */
  stored?: number;
  problemIds?: string[];
  /** False when the pass resumed state from an older build: its counts are partial */
  counted?: boolean;
}

const passKey = (kind: OwnershipKind) => `ownership:sweep:${kind}`;

/**
 * Set by the admin rebuild job (ownershipRebuild.ts) at every step, value = the job id. While it is
 * fresh, reader heals and the weekly reconcile leave the kind to the job: competing for the lease
 * they made each job step retry, and every retry restarted the pass (QA reset 2026-11-11).
 */
export const ownershipRebuildKey = (kind: OwnershipKind) => `ownership:rebuild:${kind}`;
/** A rebuild mark older than this belongs to a job that died; heals take over again. */
export const OWNERSHIP_REBUILD_ACTIVE_MS = 10 * 60 * 1000;

/** The job id of the rebuild running for the kind, or null. */
export async function activeOwnershipRebuild(db: SearchDb, kind: OwnershipKind, now = Date.now()): Promise<string | null> {
  const row = await db.prepare('SELECT value, updated_at FROM search_meta WHERE key = ?').bind(ownershipRebuildKey(kind)).first<{ value: string; updated_at: number }>();
  return row && Number(row.updated_at) >= now - OWNERSHIP_REBUILD_ACTIVE_MS ? row.value : null;
}
const leaseKey = (kind: OwnershipKind) => `ownership:heal:${kind}`;

async function readPass(db: SearchDb, kind: OwnershipKind): Promise<PassState | null> {
  const row = await db.prepare('SELECT value FROM search_meta WHERE key = ?').bind(passKey(kind)).first<{ value: string }>();
  if (!row) return null;
  try {
    const state = JSON.parse(row.value) as PassState;
    return state.stored === undefined ? { ...state, counted: false } : state;
  } catch {
    return null;
  }
}

export interface OwnershipPassResult {
  kind: OwnershipKind;
  pages: number;
  scanned: number;
  done: boolean;
  complete: boolean;
  /** Set when the pass finished: the drift it found, or null when the index holds every object */
  drift?: OwnershipDrift | null;
  /** Objects this run queued for the repair job */
  queuedRepairs?: number;
}

/** Forget the kind's pass in progress, so the next step starts a full pass from the first key. */
export async function resetOwnershipPass(db: SearchDb, kind: OwnershipKind): Promise<void> {
  await db.prepare('DELETE FROM search_meta WHERE key = ?').bind(passKey(kind)).run();
}

/** Drift flags of every kind (admin Errors page), oldest kind order. */
/** The drift rows, as a range on the primary key (';' sorts right after ':'); a LIKE here is a full table scan. */
export const OWNERSHIP_DRIFT_SQL = `SELECT value FROM search_meta WHERE key >= 'ownership:drift:' AND key < 'ownership:drift;' ORDER BY key`;

export async function readOwnershipDrift(db: SearchDb): Promise<OwnershipDrift[]> {
  const { results } = await db.prepare(OWNERSHIP_DRIFT_SQL).all<{ value: string }>();
  const out: OwnershipDrift[] = [];
  for (const row of results ?? []) {
    try {
      out.push(JSON.parse(row.value) as OwnershipDrift);
    } catch {
      // A malformed flag is rewritten by the next pass
    }
  }
  return out;
}

/**
 * Advance the kind's rebuild pass by up to `maxPages` pages. The cursor is
 * kept in search_meta, so passes resume across job steps and internal calls.
 * When the bucket has been fully walked, rows not seen since the pass started
 * are pruned (objects removed without going through api-videos).
 *
 * Objects a page could not read or whose write was refused are queued for
 * the repair job (index_repairs) and no longer block the pass: the kind is
 * marked complete when every listed object has a row or is queued for repair
 * (one stuck object used to keep a kind incomplete, and every reader on R2
 * scans, forever). Otherwise the marker is removed and the drift flag set.
 */
export async function runOwnershipPass(
  env: OwnershipEnv,
  kind: OwnershipKind,
  options: { maxPages?: number; pageSize?: number; now?: () => number } = {},
): Promise<OwnershipPassResult> {
  const db = dbOf(env);
  const result: OwnershipPassResult = { kind, pages: 0, scanned: 0, done: false, complete: false };
  if (!db || !env[BUCKET_FOR_KIND[kind]]) return result;
  const clock = options.now ?? Date.now;
  const maxPages = Math.max(1, options.maxPages ?? OWNERSHIP_HEAL_PAGES);
  let state: PassState = (await readPass(db, kind)) ?? { cursor: null, startedAt: clock(), failed: 0, skipped: 0, stored: 0, problemIds: [], counted: true };

  while (result.pages < maxPages) {
    // Never write an indexed_at older than state.startedAt (guards against clock skew across isolates
    // in a multi-step rebuild job, so rows seen on later steps are never pruned by this pass)
    const pageNow = Math.max(clock(), state.startedAt);
    const page = await backfillOwnershipPage(env, kind, { cursor: state.cursor, limit: options.pageSize, now: pageNow });
    // Objects the page could not index: repaired one by one, never blocking the pass
    const repairNow = clock();
    const repairs = [
      ...page.refusedIds.map(id => ({ id, reason: 'pass-refused' as const, error: 'a delete newer than the stored object blocked the write' })),
      ...page.failedIds.map(id => ({ id, reason: 'pass-unreadable' as const, error: 'the pass could not read the object' })),
    ];
    // These objects were listed. Preserve any existing row until the repair job refreshes it.
    for (let i = 0; i < repairs.length; i += 25) {
      await db.batch(repairs.slice(i, i + 25).flatMap(repair => [
        indexRepairStatement(db, { ...repair, entity: kind, key: ownershipObjectKey(kind, repair.id) }, repairNow),
        ownershipSeenStatement(db, kind, repair.id, pageNow),
      ]));
    }
    if (repairs.length) {
      result.queuedRepairs = (result.queuedRepairs ?? 0) + repairs.length;
      try {
        await kickRepairJob(env as RepairJobEnv, repairNow);
      } catch (error) {
        logger.warn('[Ownership] Could not kick repair job after queueing pass repairs', { kind, queued: repairs.length, error: errorText(error) });
      }
    }
    result.pages++;
    result.scanned += page.scanned;
    state = {
      ...state,
      cursor: page.nextCursor,
      failed: state.failed + page.failed,
      skipped: (state.skipped ?? 0) + page.skipped,
      stored: (state.stored ?? 0) + page.scanned - page.removed - page.unindexable,
      problemIds: [...(state.problemIds ?? []), ...page.problemIds].slice(0, OWNERSHIP_DRIFT_SAMPLE),
    };
    if (page.done) {
      result.done = true;
      break;
    }
    // Saved after every page: a step that fails or is cancelled (D1 overloaded, waitUntil budget)
    // loses one page, not all of them. Saved only at the end, QA's video pass restarted from the
    // same cursor for 45 minutes on 2026-11-11 while every attempt failed partway.
    await setMeta(db, passKey(kind), JSON.stringify(state), clock());
  }

  const now = clock();
  if (!result.done) return result;
  const invalidated = await db.prepare('SELECT updated_at FROM search_meta WHERE key = ?')
    .bind(ownershipInvalidatedKey(kind)).first<{ updated_at: number }>();
  const skipped = state.skipped ?? 0;
  // A pass resumed from an older build's state did not count skips on its first pages.
  // `invalidated` is only written by workers built before per-object repairs (rollout).
  const trustworthy = state.counted !== false
    && !(invalidated && Number(invalidated.updated_at) >= state.startedAt);
  const statements = [
    db.prepare(`DELETE FROM ${OWNERSHIP_TABLE} WHERE kind = ? AND indexed_at < ?`).bind(kind, state.startedAt),
    db.prepare('DELETE FROM search_meta WHERE key = ?').bind(passKey(kind)),
    db.prepare('DELETE FROM search_meta WHERE key = ?').bind(legacyOwnershipCompleteKey(kind)),
  ];
  // Role rows of channels the pass pruned (removed without going through api-videos)
  if (kind === 'channel') {
    statements.splice(1, 0, db.prepare(
      `DELETE FROM ${CHANNEL_ACCESS_TABLE} WHERE channel_id NOT IN (SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel')`,
    ));
  }
  await db.batch(statements);
  // Compared after the prune: a row the pass saw is never pruned, so a missing one is drift
  result.drift = await recordOwnershipDrift(db, kind, state, now);
  result.complete = trustworthy && !result.drift;
  await (result.complete
    ? db.prepare(
      `INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(ownershipCompleteKey(kind), String(state.startedAt), now)
    // An earlier pass's marker must not outlive a pass that found the index incomplete
    : db.prepare('DELETE FROM search_meta WHERE key = ?').bind(ownershipCompleteKey(kind))).run();
  logger.info('[Ownership] Pass finished', { kind, startedAt: state.startedAt, failed: state.failed, skipped, complete: result.complete });
  return result;
}

/**
 * Compare the index with what the finished pass listed and set or clear the
 * drift flag. Rows beyond the listed count are objects created during the
 * pass (written inline after the listing passed their key): not drift.
 * `stored` in the flag is the listed count minus objects deleted meanwhile.
 */
async function recordOwnershipDrift(db: SearchDb, kind: OwnershipKind, state: PassState, now: number): Promise<OwnershipDrift | null> {
  // Objects deleted while the pass ran were listed but rightly have no row (their tombstone is newer than the pass start)
  const deleted = await db.prepare('SELECT COUNT(*) AS n FROM search_tombstones WHERE entity = ? AND version >= ? AND version <= ?')
    .bind(ownershipTombstone(kind), state.startedAt, now).first<{ n: number }>();
  const stored = Math.max(0, (state.stored ?? 0) - Number(deleted?.n ?? 0));
  const skipped = state.skipped ?? 0;
  const counted = state.counted !== false;
  // Count both in one snapshot so a concurrent repair moving from the queue to the index
  // cannot be missed. A queued repair only covers an object that has no row yet.
  const counts = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM ${OWNERSHIP_TABLE} WHERE kind = ?) AS indexed,
            (SELECT COUNT(*) FROM ${INDEX_REPAIRS_TABLE} r WHERE r.entity = ? AND r.status = 'pending'
             AND NOT EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} o WHERE o.kind = r.entity AND o.id = r.id)) AS queued`,
  ).bind(kind, kind).first<{ indexed: number; queued: number }>();
  const indexed = Number(counts?.indexed ?? 0);
  const queued = Number(counts?.queued ?? 0);
  if (indexed + queued >= stored) {
    // Partial counts from an older build's state give no verdict; the next pass decides
    if (counted) await db.prepare('DELETE FROM search_meta WHERE key = ?').bind(ownershipDriftKey(kind)).run();
    return null;
  }
  const drift: OwnershipDrift = {
    kind,
    stored,
    indexed,
    skipped,
    failed: state.failed,
    sampleIds: state.problemIds ?? [],
    at: new Date(now).toISOString(),
  };
  await setMeta(db, ownershipDriftKey(kind), JSON.stringify(drift), now);
  logger.warn('[Ownership] Index does not hold every stored object', { alert: 'ownership_drift', ...drift });
  return drift;
}

/**
 * Advance every kind's pass inline (internal endpoint and tests). The daily
 * cron no longer calls this: it queues one rebuild job per kind
 * (startIndexReconcile in ./reconcileJobs.ts), which finishes a whole pass in
 * minutes instead of 2000 objects a day.
 */
export async function reconcileOwnershipIndex(
  env: OwnershipEnv,
  options: { pagesPerKind?: number; pageSize?: number; now?: () => number } = {},
): Promise<Record<OwnershipKind, OwnershipPassResult>> {
  const summary = {} as Record<OwnershipKind, OwnershipPassResult>;
  const db = dbOf(env);
  // Profiles are indexed for the admin's user list (0005_admin_content.sql)
  for (const kind of ['channel', ...ALL_OWNERSHIP_KINDS.filter(k => k !== 'channel')] as OwnershipKind[]) {
    summary[kind] = { kind, pages: 0, scanned: 0, done: false, complete: false };
    if (!db || !env[BUCKET_FOR_KIND[kind]]) continue;
    // Share the self-heal lease so the cron and a heal never walk the same cursor at once.
    const lease = await acquireHealLease(db, kind, (options.now ?? Date.now)());
    if (lease === null) continue;
    try {
      await healDirtyOwnership(env, kind);
      summary[kind] = await runOwnershipPass(env, kind, { maxPages: options.pagesPerKind ?? 20, pageSize: options.pageSize, now: options.now });
    } finally {
      await releaseHealLease(db, kind, lease);
    }
  }
  logger.info('[Ownership] Reconcile finished', summary);
  return summary;
}

/**
 * Take the heal lease; false when another heal holds it. Every reader that
 * falls back to a scan asks for it, so a held lease is seen with a read first
 * and only a free (or expired) one costs a write (SCALABILITY-AUDIT AV-17).
 */
async function acquireHealLease(db: SearchDb, kind: OwnershipKind, now: number, options: { rebuild?: boolean } = {}): Promise<number | null> {
  // One read for both: the lease, and (except for the rebuild job itself) a running rebuild's claim
  const { results } = await db.prepare('SELECT key, updated_at FROM search_meta WHERE key IN (?, ?)')
    .bind(leaseKey(kind), ownershipRebuildKey(kind)).all<{ key: string; updated_at: number }>();
  const held = (results ?? []).find(r => r.key === leaseKey(kind));
  const claim = (results ?? []).find(r => r.key === ownershipRebuildKey(kind));
  if (!options.rebuild && claim && Number(claim.updated_at) >= now - OWNERSHIP_REBUILD_ACTIVE_MS) return null;
  if (held && Number(held.updated_at) >= now - OWNERSHIP_HEAL_LEASE_MS) return null;
  const outcome = await db.prepare(
    `INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'lease', ?)
     ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at WHERE search_meta.updated_at < ?`,
  ).bind(leaseKey(kind), now, now - OWNERSHIP_HEAL_LEASE_MS).run() as { meta?: { changes?: number } };
  return Number(outcome?.meta?.changes) > 0 ? now : null;
}

/**
 * Release the lease taken at `acquiredAt`, and only that one. A step that overran its lease
 * (or a lease an operator set) must not be deleted by an earlier holder finishing: before, any
 * finishing heal deleted whatever lease was there (QA reset 2026-11-11: an in-flight heal removed
 * the operator's hold and new heals started during the rebuild).
 */
async function releaseHealLease(db: SearchDb, kind: OwnershipKind, acquiredAt: number): Promise<void> {
  await db.prepare('DELETE FROM search_meta WHERE key = ? AND updated_at = ?').bind(leaseKey(kind), acquiredAt).run();
}

/**
 * Run `task` holding the kind's pass lease (shared with the cron and
 * self-heal, so two passes never walk the same cursor). Null when another
 * pass holds it.
 */
export async function withOwnershipLease<T>(env: OwnershipEnv, kind: OwnershipKind, task: () => Promise<T>, now = Date.now(), options: { rebuild?: boolean } = {}): Promise<T | null> {
  const db = dbOf(env);
  if (!db) throw new Error('SEARCH_DB is not bound');
  const lease = await acquireHealLease(db, kind, now, options);
  if (lease === null) return null;
  try {
    return await task();
  } finally {
    await releaseHealLease(db, kind, lease);
  }
}

/** Dirty rows one heal step re-reads (a Worker's subrequest budget). */
export const OWNERSHIP_DIRTY_HEAL_LIMIT = 100;

/**
 * Re-sync rows whose last write failed (#859): read each object from R2 (the
 * source of truth) and write its row, or delete the row when the object is
 * gone. A mark is cleared only if no newer failure re-marked the row meanwhile.
 * Returns how many were healed; a row that fails again keeps its mark.
 */
export async function healDirtyOwnership(env: OwnershipEnv, kind: OwnershipKind, limit = OWNERSHIP_DIRTY_HEAL_LIMIT): Promise<number> {
  const db = dbOf(env);
  const bucket = env[BUCKET_FOR_KIND[kind]] as R2Bucket | undefined;
  if (!db || !bucket) return 0;
  const prefix = ownershipDirtyPrefix(kind);
  const { results } = await db.prepare('SELECT key, updated_at FROM search_meta WHERE key > ? AND key < ? ORDER BY updated_at LIMIT ?')
    .bind(prefix, `${prefix}\u007f`, limit).all<{ key: string; updated_at: number }>();
  let healed = 0;
  for (const mark of results ?? []) {
    const id = mark.key.slice(prefix.length);
    try {
      const stored = await bucket.get(id);
      const value = stored ? await stored.json<Record<string, unknown>>() : null;
      const now = Date.now();
      await syncOwnership(db, kind, id, value, now, stored ? (r2Version(stored) ?? now) : now);
      await db.prepare('DELETE FROM search_meta WHERE key = ? AND updated_at <= ?').bind(mark.key, mark.updated_at).run();
      healed++;
    } catch (error) {
      logger.warn('[Ownership] Could not re-sync a dirty row', { kind, id, error: errorText(error) });
    }
  }
  if (healed) logger.info('[Ownership] Dirty rows re-synced', { kind, healed, seen: (results ?? []).length });
  return healed;
}

/** A reader's heal request is honoured at most this often per kind (the job dedupes too). */
export const OWNERSHIP_HEAL_REQUEST_MS = 10 * 60 * 1000;
const healRequestKey = (kind: OwnershipKind) => `ownership:heal-queued:${kind}`;

/**
 * Called by a reader that fell back to an R2 scan: queue the kind's rebuild
 * job (admin-jobs queue, resumable steps, retries, Errors page on failure).
 * Nothing runs in the request: one read when a heal was requested recently,
 * else a lease write and the job lookup. Returns the background promise (also
 * handed to waitUntil) so tests can await it.
 */
export function scheduleOwnershipHeal(
  env: OwnershipEnv,
  waitUntil: ((promise: Promise<unknown>) => void) | null,
  kind: OwnershipKind,
): Promise<void> | null {
  const db = dbOf(env);
  if (!db || !env[BUCKET_FOR_KIND[kind]] || !env.ADMIN_JOBS_QUEUE) return null;
  const task = (async () => {
    try {
      const now = Date.now();
      const held = await db.prepare('SELECT updated_at FROM search_meta WHERE key = ?').bind(healRequestKey(kind)).first<{ updated_at: number }>();
      if (held && Number(held.updated_at) >= now - OWNERSHIP_HEAL_REQUEST_MS) return;
      const took = await db.prepare(
        `INSERT INTO search_meta (key, value, updated_at) VALUES (?, 'requested', ?)
         ON CONFLICT(key) DO UPDATE SET updated_at = excluded.updated_at WHERE search_meta.updated_at < ?`,
      ).bind(healRequestKey(kind), now, now - OWNERSHIP_HEAL_REQUEST_MS).run() as { meta?: { changes?: number } };
      if (!(Number(took?.meta?.changes) > 0)) return;
      const { job, existing } = await late('startOwnershipRebuild')(env as never, kind, 'system', { fresh: false });
      logger.info('[Ownership] Heal requested', { kind, jobId: job.id, existing });
    } catch (error) {
      logger.warn('[Ownership] Heal request failed', { kind, error: errorText(error) });
    }
  })();
  if (waitUntil) waitUntil(task);
  return task;
}

/** ExecutionContext.waitUntil of a Hono context, when the runtime provides one. */
export function waitUntilOf(c: { executionCtx?: { waitUntil(promise: Promise<unknown>): void } }): ((promise: Promise<unknown>) => void) | null {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? promise => ctx.waitUntil(promise) : null;
  } catch {
    return null;
  }
}

/** Counts for /internal/search/stats. */
export async function ownershipStats(db: SearchDb): Promise<Record<OwnershipKind, { rows: number; complete: boolean }>> {
  const { results } = await db.prepare(
    `SELECT kind, COUNT(*) AS rows FROM ${OWNERSHIP_TABLE} GROUP BY kind`,
  ).all<{ kind: OwnershipKind; rows: number }>();
  const stats = {} as Record<OwnershipKind, { rows: number; complete: boolean }>;
  for (const kind of ALL_OWNERSHIP_KINDS) {
    stats[kind] = {
      rows: Number((results ?? []).find(r => r.kind === kind)?.rows) || 0,
      complete: await isOwnershipComplete(db, kind),
    };
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Studio Videos tab
// ---------------------------------------------------------------------------

/**
 * A Studio Videos list: every video of the channel ('all', owner 2026-12-15: the creator could never
 * see all their videos at once), one status, or every video that needs attention (studio-attention.ts).
 */
export const ALL_CONTENT_STATUS = 'all' as const;
export type ChannelContentView = typeof ALL_CONTENT_STATUS | StudioVideoStatus | typeof NEEDS_ATTENTION_STATUS;

/** "Uploaded" filter: within the last N days (created_at: published, else uploaded). */
export const UPLOADED_WITHIN_DAYS = { '7d': 7, '30d': 30, '90d': 90, '365d': 365 } as const;
export type UploadedWithin = 'all' | keyof typeof UPLOADED_WITHIN_DAYS;

export interface ChannelContentQuery {
  channelId: string;
  status: ChannelContentView;
  uploaded?: UploadedWithin;
  /** Only videos with an open duplicate group in the channel's Studio scope (the DUP epic's tables, via attention_ext) */
  duplicates?: boolean;
  /** Clock for "stuck" and "uploaded" (tests pass one) */
  now?: number;
  q?: string;
  visibility?: 'all' | 'public' | 'private';
  type?: 'all' | 'videos' | 'shorts';
  duration?: 'all' | 'short' | 'medium' | 'long';
  category?: string;
  language?: string;
  sort?: 'newest' | 'oldest' | 'views' | 'title';
  limit: number;
  offset: number;
}

const CONTENT_ORDER: Record<NonNullable<ChannelContentQuery['sort']>, string> = {
  newest: 'COALESCE(created_at, 0) DESC, id',
  oldest: 'COALESCE(created_at, 0) ASC, id',
  views: 'views DESC, id',
  title: 'lower(admin_title) ASC, id',
};

/** Duration bands: under 4, 4 to 20, and over 20 minutes. */
const MEDIUM_MIN_SECONDS = 240;
const LONG_MIN_SECONDS = 1200;

/**
 * The rows that need attention in a channel: flagged ones (the partial index
 * idx_content_ownership_attention, named with INDEXED BY so a large channel reads only its flagged
 * rows; its WHERE must imply the index's) and processing ones started
 * before the stuck cut-off (idx_content_ownership_channel_status, named too: left to itself SQLite
 * may take idx_content_ownership_video_duplicate_scan and test every row of the channel).
 */
const ATTENTION_FLAGGED = `kind = 'video' AND channel_id = ? AND is_deleted = 0 AND (attention <> 0 OR attention_ext <> 0)`;
/** attention_ext's duplicate bit (triggers keep it current from duplicate_groups / _members / pair decisions) */
const HAS_DUPLICATES = `(attention_ext & ${ATTENTION_BITS.duplicate}) <> 0`;
const ATTENTION_STUCK = `kind = 'video' AND channel_id = ? AND is_deleted = 0 AND studio_status = 'processing' AND processing_since < ?`;
/** How many videos of a channel need attention: binds channel, channel, the stuck cut-off. */
export const NEEDS_ATTENTION_COUNT_SQL = `SELECT COUNT(*) AS total FROM (SELECT id FROM ${OWNERSHIP_TABLE} INDEXED BY idx_content_ownership_attention WHERE ${ATTENTION_FLAGGED}
           UNION SELECT id FROM ${OWNERSHIP_TABLE} INDEXED BY idx_content_ownership_channel_status WHERE ${ATTENTION_STUCK})`;

/** The filters every view shares, as SQL terms and their values (the status/attention part apart). */
function contentFilters(query: ChannelContentQuery, now: number): { where: string[]; values: unknown[] } {
  const where: string[] = [];
  const values: unknown[] = [];
  if (query.q) { where.push('instr(lower(admin_title), ?) > 0'); values.push(query.q.toLowerCase()); }
  if (query.visibility === 'public') where.push('is_public = 1');
  if (query.visibility === 'private') where.push('is_public = 0');
  // The one Short rule (video-format.ts), as the is_short column holds it
  if (query.type === 'shorts') where.push('is_short = 1');
  if (query.type === 'videos') where.push('is_short = 0');
  if (query.duration === 'short') { where.push('duration < ?'); values.push(MEDIUM_MIN_SECONDS); }
  if (query.duration === 'medium') { where.push('duration >= ? AND duration <= ?'); values.push(MEDIUM_MIN_SECONDS, LONG_MIN_SECONDS); }
  if (query.duration === 'long') { where.push('duration > ?'); values.push(LONG_MIN_SECONDS); }
  if (query.category) { where.push('category = ?'); values.push(query.category); }
  if (query.language) { where.push('language = ?'); values.push(query.language); }
  if (query.duplicates) where.push(HAS_DUPLICATES);
  if (query.uploaded && query.uploaded !== 'all') { where.push('created_at >= ?'); values.push(now - UPLOADED_WITHIN_DAYS[query.uploaded] * 86_400_000); }
  return { where, values };
}

/** Ids of one page of a channel's videos in a view, or null while the index isn't usable. */
export function channelContentIds(env: OwnershipEnv, query: ChannelContentQuery): Promise<IndexRead<string[]> | null> {
  return fromIndex(env, 'video', async db => {
    const now = query.now ?? Date.now();
    const filters = contentFilters(query, now);
    const order = CONTENT_ORDER[query.sort ?? 'newest'];
    if (query.status === NEEDS_ATTENTION_STATUS) {
      // Two indexed branches; UNION drops a row that is both flagged and stuck
      const extra = filters.where.map(term => ` AND ${term}`).join('');
      const { results } = await db.prepare(
        `SELECT id FROM (
           SELECT id, created_at, views, admin_title FROM ${OWNERSHIP_TABLE} INDEXED BY idx_content_ownership_attention WHERE ${ATTENTION_FLAGGED}${extra}
           UNION SELECT id, created_at, views, admin_title FROM ${OWNERSHIP_TABLE} INDEXED BY idx_content_ownership_channel_status WHERE ${ATTENTION_STUCK}${extra}
         ) ORDER BY ${order} LIMIT ? OFFSET ?`,
      ).bind(query.channelId, ...filters.values, query.channelId, now - STUDIO_STUCK_AFTER_MS, ...filters.values, query.limit, query.offset).all<{ id: string }>();
      return (results ?? []).map(r => r.id);
    }
    // All: every video of the channel that is not deleted (Recently deleted has its own list)
    const all = query.status === ALL_CONTENT_STATUS;
    const where = [`kind = 'video'`, 'channel_id = ?', 'is_deleted = 0', ...(all ? [] : ['studio_status = ?']), ...filters.where];
    const { results } = await db.prepare(
      `SELECT id FROM ${OWNERSHIP_TABLE} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`,
    ).bind(query.channelId, ...(all ? [] : [query.status]), ...filters.values, query.limit, query.offset).all<{ id: string }>();
    return (results ?? []).map(r => r.id);
  });
}

/** A video's place in its channel's newest-first list. */
export interface ChannelVideoPlace { id: string; createdAt: number }

/** The channel's next videos after `after`, newest first, deleted ones left out. Reading on from a place (not an offset) skips and repeats nothing when videos come or go between pages. `only`: of these videos. */
export function channelVideosAfter(env: OwnershipEnv, channelId: string, after: ChannelVideoPlace | null, limit: number, only?: readonly string[]): Promise<IndexRead<ChannelVideoPlace[]> | null> {
  return fromIndex(env, 'video', async db => {
    const { results } = await db.prepare(
      `SELECT id, COALESCE(created_at, 0) AS createdAt FROM ${OWNERSHIP_TABLE}
       WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0${after ? ' AND (COALESCE(created_at, 0) < ? OR (COALESCE(created_at, 0) = ? AND id > ?))' : ''}${only ? ' AND id IN (SELECT value FROM json_each(?))' : ''}
       ORDER BY ${CONTENT_ORDER.newest} LIMIT ?`,
    ).bind(channelId, ...(after ? [after.createdAt, after.createdAt, after.id] : []), ...(only ? [JSON.stringify(only)] : []), limit).all<ChannelVideoPlace>();
    return results ?? [];
  });
}

/** The summary's keys: each status, needs_attention, and duplicates (videos with an open duplicate group, any status). */
export type ChannelContentCountKey = ChannelContentView | 'duplicates';

/** Videos per status in a channel, how many need attention and how many have duplicates; zero for empty ones (complete: false while the index is being healed), or null when D1 can't be read. */
export function channelContentCounts(env: OwnershipEnv, channelId: string, now = Date.now()): Promise<IndexRead<Record<ChannelContentCountKey, number>> | null> {
  return fromIndex(env, 'video', async db => {
    const [statuses, attention, duplicates] = await Promise.all([
      db.prepare(
        `SELECT studio_status AS status, COUNT(*) AS total FROM ${OWNERSHIP_TABLE}
         WHERE kind = 'video' AND channel_id = ? AND is_deleted = 0 GROUP BY studio_status`,
      ).bind(channelId).all<{ status: StudioVideoStatus; total: number }>(),
      db.prepare(NEEDS_ATTENTION_COUNT_SQL).bind(channelId, channelId, now - STUDIO_STUCK_AFTER_MS).first<{ total: number }>(),
      db.prepare(
        `SELECT COUNT(*) AS total FROM ${OWNERSHIP_TABLE} INDEXED BY idx_content_ownership_attention WHERE ${ATTENTION_FLAGGED} AND ${HAS_DUPLICATES}`,
      ).bind(channelId).first<{ total: number }>(),
    ]);
    const counts = Object.fromEntries([ALL_CONTENT_STATUS, ...STUDIO_VIDEO_STATUSES, NEEDS_ATTENTION_STATUS, 'duplicates'].map(key => [key, 0])) as Record<ChannelContentCountKey, number>;
    for (const row of statuses.results ?? []) {
      if (row.status in counts) counts[row.status] = row.total;
      // All counts every video that is not deleted, whatever its status
      counts[ALL_CONTENT_STATUS] += Number(row.total) || 0;
    }
    counts[NEEDS_ATTENTION_STATUS] = Number(attention?.total) || 0;
    counts.duplicates = Number(duplicates?.total) || 0;
    return counts;
  });
}

/** The attention columns of these videos' rows (the list's reason chips read them with the object). */
export async function channelContentAttention(env: OwnershipEnv, ids: string[]): Promise<Map<string, { attention: number; attentionExt: number; processingSince: number | null }>> {
  const out = new Map<string, { attention: number; attentionExt: number; processingSince: number | null }>();
  const db = dbOf(env);
  if (!db || ids.length === 0) return out;
  const { results } = await db.prepare(
    `SELECT id, attention, attention_ext, processing_since FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id IN (${ids.map(() => '?').join(', ')})`,
  ).bind(...ids).all<{ id: string; attention: number; attention_ext: number; processing_since: number | null }>();
  for (const row of results ?? []) out.set(row.id, { attention: Number(row.attention) || 0, attentionExt: Number(row.attention_ext) || 0, processingSince: row.processing_since ?? null });
  return out;
}

/**
 * The open duplicate group (Studio scope of the channel) each of these videos is in, so a row links
 * to that group's compare view. Only asked for rows whose duplicate bit is set.
 */
export async function channelDuplicateGroups(env: OwnershipEnv, channelId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const db = dbOf(env);
  if (!db || ids.length === 0) return out;
  const { results } = await db.prepare(
    `SELECT me.video_id AS video_id, MIN(me.group_id) AS group_id FROM duplicate_group_members me
       JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = ?
     WHERE me.video_id IN (${ids.map(() => '?').join(', ')}) GROUP BY me.video_id`,
  ).bind(`studio:${channelId}`, ...ids).all<{ video_id: string; group_id: string }>();
  for (const row of results ?? []) out.set(row.video_id, row.group_id);
  return out;
}

/** Rows one request may fill, within a Worker's subrequest limit. */
const CONTENT_HEAL_LIMIT = 200;

/**
 * Fills a channel's rows that predate the Studio columns, so the Videos tab
 * is right before the deploy backfill has reached them. Returns false if rows
 * are left or the index can't be read.
 */
export async function healChannelContentRows(
  env: OwnershipEnv,
  channelId: string,
  load: (id: string) => Promise<unknown | null>,
): Promise<boolean> {
  const db = dbOf(env);
  if (!db) return false;
  try {
    // Rows from before the Studio columns, or from admin columns version 1 (before attention, 0164).
    // Version 0 rows (no admin columns at all) are the admin rebuild's to rewrite.
    const select = `SELECT id FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND channel_id = ? AND (studio_status IS NULL OR (admin_cols >= 1 AND admin_cols < ?)) LIMIT ?`;
    const { results } = await db.prepare(select).bind(channelId, OWNERSHIP_ADMIN_COLS_VERSION, CONTENT_HEAL_LIMIT).all<{ id: string }>();
    await Promise.all((results ?? []).map(async ({ id }) => {
      const object = await load(id);
      const row = object == null ? null : projectOwnership('video', id, object);
      // Only the Studio columns, only while still stale: a newer write or the ownership pass owns
      // the rest of the row (and its version). Version 2 added only the attention columns, so a
      // version 1 row is current once they are written; a version 0 row keeps 0 for the rebuild.
      await (row?.studioStatus
        ? db.prepare(
            `UPDATE ${OWNERSHIP_TABLE} SET studio_status = ?, category = ?, language = ?, attention = ?, processing_since = ?,
               admin_cols = CASE WHEN admin_cols >= 1 THEN max(admin_cols, ?) ELSE admin_cols END
             WHERE kind = 'video' AND id = ? AND (studio_status IS NULL OR (admin_cols >= 1 AND admin_cols < ?))`,
          ).bind(row.studioStatus, row.category, row.language, row.attention ?? 0, row.processingSince ?? null, OWNERSHIP_ADMIN_COLS_VERSION, id, OWNERSHIP_ADMIN_COLS_VERSION)
        : db.prepare(`DELETE FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ? AND studio_status IS NULL`).bind(id)
      ).run();
    }));
    const left = await db.prepare(select).bind(channelId, OWNERSHIP_ADMIN_COLS_VERSION, 1).all<{ id: string }>();
    return (left.results ?? []).length === 0;
  } catch (error) {
    logger.warn('[Ownership] Could not fill Studio columns', { channelId, error: errorText(error) });
    return false;
  }
}
