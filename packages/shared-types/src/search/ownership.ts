/**
 * Ownership index for videos, channels, playlists, live streams and profiles.
 *
 * The search tables only hold public content. Owner- and channel-scoped
 * listings ("my channels", a channel's videos and totals, channel-filtered
 * video search) need every object, including private, scheduled, processing,
 * hidden and soft-deleted ones, so they get their own table:
 * apps/api-videos/migrations/search/0002_content_ownership.sql.
 *
 * Projection is pure and shared so api-videos (inline on R2 writes) and the
 * processor (SearchIndexSync / moderation messages) write identical rows.
 * Readers trust the table only once a full pass of the bucket has completed
 * (`ownershipCompleteKey`). A failed write no longer clears that marker (one
 * object sent every reader to R2 scans for days): the object is recorded in
 * index_repairs (./repairs.ts) and the api-videos repair job rewrites it.
 */

import { normalizeSearchText } from './normalize';
import { NOT_TOMBSTONED, type SearchDb, type SearchStatement } from './store';
import { recordIndexRepair, type IndexRepairReason } from './repairs';
import type { SearchEntityType } from './documents';
import { isShort, type VideoFormatInput } from '../video-format';
import { channelMembersOf } from '../channel-roles';
import { hasOpenFormatIssue } from '../video-format-ops';
import { resolveDisplayName, type NameFields } from '../display-name';

export type OwnershipKind = 'video' | 'channel' | 'profile' | 'playlist' | 'stream';

/**
 * Kinds the public endpoints read. Profiles are indexed for the admin's user
 * list only (apps/api-videos/migrations/search/0005_admin_content.sql).
 * Playlists and live streams (`livestream:<id>` in the videos bucket) back
 * the channel Playlists and Live tabs (migrations/search/0070_list_indexes.sql).
 */
export const OWNERSHIP_KINDS: ReadonlyArray<OwnershipKind> = ['video', 'channel', 'playlist', 'stream'];
export const ALL_OWNERSHIP_KINDS: ReadonlyArray<OwnershipKind> = ['video', 'channel', 'profile', 'playlist', 'stream'];

/**
 * Where each kind is stored: its R2 binding and, for live streams, the key
 * prefix inside the videos bucket (`livestream:<id>`; the row id is `<id>`).
 */
export const OWNERSHIP_SOURCES: Readonly<Record<OwnershipKind, { bucket: string; prefix?: string }>> = {
  video: { bucket: 'videos' },
  channel: { bucket: 'channels' },
  profile: { bucket: 'profiles' },
  playlist: { bucket: 'playlists' },
  stream: { bucket: 'videos', prefix: 'livestream:' },
};

/** R2 key of an ownership row's object. */
export function ownershipObjectKey(kind: OwnershipKind, id: string): string {
  return `${OWNERSHIP_SOURCES[kind].prefix ?? ''}${id}`;
}

/**
 * Version of the admin columns (title, handle, email, verified, suspended,
 * subscribers). 2: Studio "Needs attention" columns (attention, processing_since; migration 0164),
 * so rows written before them are re-projected (admin rebuild, and per channel in Studio). Rows written before 0005 have admin_cols = 0 until the next
 * ownership pass rewrites them; admin lists rebuild while any remain.
 */
export const OWNERSHIP_ADMIN_COLS_VERSION = 2;

export const OWNERSHIP_TABLE = 'content_ownership';

/**
 * search_meta key set when a full ownership pass of a bucket has completed.
 * v2: markers written before passes counted skipped objects (2026-11-10: a
 * pass dropped 345 videos and a channel yet marked the kinds complete) are
 * not trusted; readers rebuild once and the fixed pass writes the v2 marker.
 */
export function ownershipCompleteKey(kind: OwnershipKind): string {
  return `ownership:complete:v2:${kind}`;
}

/** The pre-v2 completeness marker (deleted by the next finished pass). */
export function legacyOwnershipCompleteKey(kind: OwnershipKind): string {
  return `ownership:complete:${kind}`;
}

/** search_meta key of the kind's index drift flag (see OwnershipDrift). */
export function ownershipDriftKey(kind: OwnershipKind): string {
  return `ownership:drift:${kind}`;
}

/** Most ids of skipped objects a drift flag names (the rest are counted). */
export const OWNERSHIP_DRIFT_SAMPLE = 20;

/**
 * Set by a finished ownership pass whose index does not hold every object it
 * listed in R2 (`indexed < stored`), or that skipped or failed to read some
 * of them; cleared by the next pass that indexes all of them. The admin
 * Errors page shows it with a Rebuild that queues the
 * 'search.rebuild-ownership' admin job.
 */
export interface OwnershipDrift {
  kind: OwnershipKind;
  /** Objects of this kind the pass listed in R2 */
  stored: number;
  /** Index rows of this kind after the pass */
  indexed: number;
  /** Listed objects the pass could not index (no row, unreadable as this entity, or blocked by a delete) */
  skipped: number;
  /** Listed objects the pass could not read */
  failed: number;
  /** Up to OWNERSHIP_DRIFT_SAMPLE ids of skipped or failed objects */
  sampleIds: string[];
  /** When the pass finished (ISO) */
  at: string;
}

/**
 * search_meta key holding the last time a write could not be applied. A pass
 * that started before then may have read the stale row, so it must not mark
 * the kind complete.
 */
/** Prefix of the per-row re-sync marks of a kind (ownership:dirty:<kind>:<id>). */
export function ownershipDirtyPrefix(kind: OwnershipKind): string {
  return `ownership:dirty:${kind}:`;
}

/** A row whose last write failed: the heal re-reads it from R2 (api-videos lib/search/ownership.ts). */
export function ownershipDirtyKey(kind: OwnershipKind, id: string): string {
  return `${ownershipDirtyPrefix(kind)}${id}`;
}

export function ownershipInvalidatedKey(kind: OwnershipKind): string {
  return `ownership:invalidated:${kind}`;
}

import { studioVideoStatus, type StudioVideoStatus } from '../studio-status';
import { videoAttentionBits, videoProcessingSince } from '../studio-attention';
export { STUDIO_VIDEO_STATUSES, studioFailureKind, studioTranscodeState, studioVideoStatus, type StudioVideoStatus } from '../studio-status';

export interface OwnershipRow {
  kind: OwnershipKind;
  id: string;
  ownerId: string | null;
  channelId: string | null;
  isPublic: boolean;
  isHidden: boolean;
  isDeleted: boolean;
  isLive: boolean;
  /** Short (videos only; see video-format.ts). */
  isShort: boolean;
  /** Unclassifiable Short/video with no choice made: an admin must set it (video-format-ops.ts). */
  needsFormat: boolean;
  duration: number | null;
  scheduleStatus: string | null;
  uploadStatus: string | null;
  /** Studio Videos tab columns (migrations/search/0003_content_studio_columns.sql); videos only. */
  studioStatus: StudioVideoStatus | null;
  category: string | null;
  language: string | null;
  /** Studio "Needs attention" bits the object shows (studio-attention.ts ATTENTION_BITS); videos only, 0 otherwise. */
  attention?: number;
  /** While processing: when the current attempt started (epoch ms), for "stuck"; null otherwise. */
  processingSince?: number | null;
  /** Live stream status: scheduled | live | ended | cancelled (kind 'stream'; migration 0070). */
  status?: string | null;
  views: number;
  createdAt: number | null;
  updatedAt: number | null;
  /** Admin columns: video title, channel name or profile display name. */
  title?: string | null;
  /** Channel @handle or profile userName. */
  handle?: string | null;
  /** Channel contact/owner email or profile email. */
  email?: string | null;
  isVerified?: boolean;
  /** Channel suspended by an admin. */
  isSuspended?: boolean;
  subscribers?: number;
  /**
   * Playlists: every name (title, name, translations), NFKC and lower-cased, one per line, so a
   * channel's or a user's playlists are searched by title in the index (migration 0154).
   * Videos: every title (videoSearchText), for the title search in a channel's videos.
   */
  searchText?: string | null;
}

export type OwnershipSyncResult = 'upserted' | 'removed' | 'skipped';

const INTERNAL_VIDEO_PREFIXES = ['index:', 'metadata:', 'livestream:'];

type Raw = Record<string, unknown>;

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function time(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

function finite(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** The ownership kind of a search entity type (profiles and streams are synced separately; posts have none). */
export function ownershipKindFor(type: SearchEntityType | string): OwnershipKind | null {
  return type === 'video' || type === 'channel' || type === 'playlist' ? type : null;
}

function count(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return Math.max(0, Math.floor(finite(value) ?? 0));
}

/** Normal form of a title search (both the stored text and the query): NFKC, trimmed, lower-cased. */
export function normalizeTitleSearch(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase();
}

/** A playlist's names for the title search: title, name and each translation (see OwnershipRow.searchText). */
export function playlistSearchText(obj: Raw): string {
  const localized = obj.titleLocalized && typeof obj.titleLocalized === 'object' && !Array.isArray(obj.titleLocalized) ? Object.values(obj.titleLocalized as Raw) : [];
  const names = [obj.title, obj.name, ...localized].filter((v): v is string => typeof v === 'string' && !!v.trim()).map(normalizeTitleSearch);
  // '' (not NULL) for an untitled playlist: NULL means "written before search_text" (always a candidate)
  return [...new Set(names)].join('\n');
}

/**
 * A video's titles for the title search in a channel (see OwnershipRow.searchText): the title and each translation,
 * one per line, as normalizeSearchText writes them (Arabic marks, hamzas and case folded, signs as spaces). What is
 * asked for is written the same way, and found in any part of a title.
 */
export function videoSearchText(video: { title?: unknown; titleLocalized?: unknown }): string {
  const localized = video.titleLocalized && typeof video.titleLocalized === 'object' && !Array.isArray(video.titleLocalized) ? Object.values(video.titleLocalized as Raw) : [];
  const titles = [video.title, ...localized].filter((v): v is string => typeof v === 'string').map(normalizeSearchText).filter(Boolean);
  // '' (not NULL) without a title, as playlistSearchText
  return [...new Set(titles)].join('\n');
}

/**
 * Project a stored object into an ownership row. Flags follow the endpoint
 * filters exactly (JS truthiness where the endpoints use it; videos are
 * private only when `isPublic === false`). Returns null for internal records
 * and for JSON stored under the key that is not this entity.
 */
export function projectOwnership(kind: OwnershipKind, id: string, raw: unknown): OwnershipRow | null {
  if (!id || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Raw;
  if (obj.id !== undefined && obj.id !== id) return null;
  if (kind === 'video' && INTERNAL_VIDEO_PREFIXES.some(prefix => id.startsWith(prefix))) return null;
  const common = {
    kind,
    id,
    ownerId: text(obj.userId),
    isHidden: Boolean(obj.isHidden),
    isDeleted: Boolean(obj.isDeleted),
    views: Math.max(0, Math.floor(finite(obj.views) ?? 0)),
    // Videos: the publish date (publishedAt, else the upload), so "newest" follows the "Published on"
    // date the pages show, as search already does (documents.ts)
    createdAt: time(kind === 'video' ? (obj.publishedAt ?? obj.dateCreated) : obj.dateCreated),
    updatedAt: time(obj.dateModified),
  };
  if (kind === 'profile') {
    // The admin title: display name, else first + last (resolveDisplayName)
    const name = resolveDisplayName(obj as NameFields) || null;
    return {
      ...common,
      ownerId: id,
      channelId: null,
      isPublic: true,
      isLive: false,
      isShort: false,
      needsFormat: false,
      duration: null,
      scheduleStatus: null,
      uploadStatus: null,
      studioStatus: null,
      category: null,
      language: null,
      title: name,
      handle: text(obj.userName),
      email: text(obj.email),
      isVerified: false,
      isSuspended: false,
      subscribers: 0,
    };
  }
  if (kind === 'playlist') {
    return {
      ...common,
      channelId: text(obj.channelId),
      isPublic: obj.isPublic !== false,
      isLive: false,
      isShort: false,
      needsFormat: false,
      duration: null,
      scheduleStatus: null,
      uploadStatus: null,
      studioStatus: null,
      category: null,
      language: null,
      // Watch later and other system playlists are listed in the Library only
      status: typeof obj.systemType === 'string' || id.startsWith('watch-later-') ? 'system' : null,
      title: text(obj.name) ?? text(obj.title),
      searchText: playlistSearchText(obj),
      handle: null,
      email: null,
      isVerified: false,
      isSuspended: false,
      subscribers: 0,
    };
  }
  if (kind === 'stream') {
    const status = text(obj.status) ?? 'scheduled';
    return {
      ...common,
      channelId: text(obj.channelId),
      isPublic: obj.isPrivate !== true,
      isLive: status === 'live',
      isShort: false,
      needsFormat: false,
      duration: null,
      scheduleStatus: null,
      uploadStatus: null,
      studioStatus: null,
      category: null,
      language: null,
      status,
      title: text(obj.title),
      handle: null,
      email: null,
      isVerified: false,
      isSuspended: false,
      subscribers: 0,
    };
  }
  if (kind === 'channel') {
    return {
      ...common,
      channelId: id,
      isPublic: !obj.isPrivate,
      isLive: false,
      isShort: false,
      needsFormat: false,
      duration: null,
      scheduleStatus: null,
      uploadStatus: null,
      studioStatus: null,
      category: null,
      language: null,
      title: text(obj.name),
      handle: text(obj.handle),
      email: text(obj.email),
      isVerified: Boolean(obj.isVerified),
      isSuspended: Boolean(obj.isSuspended),
      subscribers: count(obj.subscriberCount ?? (Array.isArray(obj.subscriptions) && obj.subscriptions.length > 0 ? obj.subscriptions : obj.subscribers)),
    };
  }
  return {
    ...common,
    channelId: text(obj.channelId),
    isPublic: obj.isPublic !== false,
    isLive: Boolean(obj.isLive),
    isShort: isShort(obj as VideoFormatInput),
    needsFormat: hasOpenFormatIssue(obj as never),
    duration: finite(obj.duration),
    scheduleStatus: text(obj.scheduledPublishStatus),
    uploadStatus: text(obj.uploadStatus),
    studioStatus: studioVideoStatus(obj),
    attention: videoAttentionBits(obj as never),
    processingSince: videoProcessingSince(obj as never),
    category: text(obj.category),
    language: text(obj.language),
    title: text(obj.title),
    searchText: videoSearchText(obj),
    handle: null,
    email: null,
    isVerified: false,
    isSuspended: false,
    subscribers: 0,
  };
}

function int(value: boolean): number {
  return value ? 1 : 0;
}

/** Tombstone namespace of the ownership index (the search index uses the bare entity type). */
export function ownershipTombstone(kind: OwnershipKind): string {
  return `own:${kind}`;
}

/**
 * Upsert one row, applied only if `version` is not older than the row's and
 * than the item's last delete (SCALABILITY-AUDIT PR-8; see store.ts).
 */
/**
 * True when the incoming row differs from the stored one in anything but indexed_at and
 * source_version (null-safe). A rebuild pass re-reads unchanged objects at the same version:
 * without this check every one of them rewrote its row and its eight index entries (9 rows
 * written). On QA (2026-11-11) that was 442k row writes an hour, which overloaded the search
 * database ("D1 DB is overloaded"). The pass marks unchanged rows seen with its own cheap
 * UPDATE of indexed_at (ownershipSeenStatement). A newer version still always writes, so a
 * delayed older snapshot can never overwrite it.
 */
const OWNERSHIP_CHANGED = `(${[
  'owner_id', 'channel_id', 'is_public', 'is_hidden', 'is_deleted', 'is_live', 'duration', 'schedule_status', 'upload_status',
  'views', 'created_at', 'updated_at', 'admin_title', 'handle', 'email', 'is_verified', 'is_suspended', 'subscribers',
  'admin_cols', 'is_short', 'needs_format', 'studio_status', 'category', 'language', 'status', 'search_text',
  'attention', 'processing_since',
].map((c) => `${OWNERSHIP_TABLE}.${c} IS NOT excluded.${c}`).join(' OR ')})`;

export function ownershipUpsertStatement(db: SearchDb, row: OwnershipRow, now: number, version = now): SearchStatement {
  // views only rise: the view counter raises them between object writes
  // (websocket-server view-counter.ts), and an object read before its flush is not newer.
  return db.prepare(
    `INSERT INTO ${OWNERSHIP_TABLE} (kind, id, owner_id, channel_id, is_public, is_hidden, is_deleted, is_live, duration, schedule_status, upload_status, views, created_at, updated_at, indexed_at, source_version,
       admin_title, handle, email, is_verified, is_suspended, subscribers, admin_cols, is_short, needs_format,
       studio_status, category, language, status, search_text, attention, processing_since)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${NOT_TOMBSTONED}
     ON CONFLICT(kind, id) DO UPDATE SET
       owner_id = excluded.owner_id, channel_id = excluded.channel_id, is_public = excluded.is_public,
       is_hidden = excluded.is_hidden, is_deleted = excluded.is_deleted, is_live = excluded.is_live,
       duration = excluded.duration, schedule_status = excluded.schedule_status, upload_status = excluded.upload_status,
       created_at = excluded.created_at, updated_at = excluded.updated_at,
       indexed_at = excluded.indexed_at, source_version = excluded.source_version,
       admin_title = excluded.admin_title, handle = excluded.handle, email = excluded.email, is_verified = excluded.is_verified,
       is_suspended = excluded.is_suspended, subscribers = excluded.subscribers, admin_cols = excluded.admin_cols, is_short = excluded.is_short, needs_format = excluded.needs_format,
       studio_status = excluded.studio_status, category = excluded.category, language = excluded.language, status = excluded.status,
       search_text = excluded.search_text, attention = excluded.attention, processing_since = excluded.processing_since,
       views = max(excluded.views, ${OWNERSHIP_TABLE}.views)
     WHERE excluded.source_version >= ${OWNERSHIP_TABLE}.source_version
       AND (excluded.source_version > ${OWNERSHIP_TABLE}.source_version OR ${OWNERSHIP_CHANGED})`,
  ).bind(
    row.kind, row.id, row.ownerId, row.channelId, int(row.isPublic), int(row.isHidden), int(row.isDeleted),
    int(row.isLive), row.duration, row.scheduleStatus, row.uploadStatus, row.views, row.createdAt, row.updatedAt, now, version,
    row.title ?? null, row.handle ?? null, row.email ?? null, int(row.isVerified === true), int(row.isSuspended === true),
    row.subscribers ?? 0, OWNERSHIP_ADMIN_COLS_VERSION, int(row.isShort), int(row.needsFormat),
    row.studioStatus, row.category, row.language, row.status ?? null, row.searchText ?? null,
    row.attention ?? 0, row.processingSince ?? null,
    ownershipTombstone(row.kind), row.id, version,
  );
}

/** Delete one row (a delete is final). Pair with tombstoneStatement so older snapshots stay out. */
export function ownershipDeleteStatement(db: SearchDb, kind: OwnershipKind, id: string, _version?: number): SearchStatement {
  return db.prepare(`DELETE FROM ${OWNERSHIP_TABLE} WHERE kind = ? AND id = ?`).bind(kind, id);
}

/** Index of per-channel roles (migrations/search/0008_channel_access.sql). */
export const CHANNEL_ACCESS_TABLE = 'channel_access';

/**
 * Statements that bring a channel's access rows in line with its record
 * (`members`; null = the channel is gone). Run them after the channel's
 * ownership upsert in the same batch: they share its version guard, so an
 * older copy of the channel arriving late changes nothing.
 */
export function channelAccessStatements(db: SearchDb, channelId: string, raw: unknown, version: number): SearchStatement[] {
  if (raw == null) {
    return [db.prepare(`DELETE FROM ${CHANNEL_ACCESS_TABLE} WHERE channel_id = ?`).bind(channelId)];
  }
  const members = channelMembersOf(raw as { userId?: string | null; members?: unknown });
  const statements: SearchStatement[] = [
    // Rows from this or an older copy that the new copy no longer lists
    db.prepare(`DELETE FROM ${CHANNEL_ACCESS_TABLE} WHERE channel_id = ? AND source_version <= ?`).bind(channelId, version),
  ];
  for (const member of members) {
    statements.push(db.prepare(
      `INSERT INTO ${CHANNEL_ACCESS_TABLE} (channel_id, user_id, role, source_version)
       SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} WHERE kind = 'channel' AND id = ? AND source_version > ?)
         AND ${NOT_TOMBSTONED}
       ON CONFLICT(channel_id, user_id) DO UPDATE SET role = excluded.role, source_version = excluded.source_version
       WHERE excluded.source_version >= ${CHANNEL_ACCESS_TABLE}.source_version`,
    ).bind(channelId, member.userId, member.role, version, channelId, version, ownershipTombstone('channel'), channelId, version));
  }
  return statements;
}

/**
 * Bring one ownership row in line with the stored object (null = deleted).
 * Objects that are not this entity (see projectOwnership) are left alone.
 */
export async function syncOwnership(
  db: SearchDb,
  kind: OwnershipKind,
  id: string,
  object: unknown,
  now = Date.now(),
  version = now,
): Promise<OwnershipSyncResult> {
  if (object == null) {
    // Tombstone at the newer of the delete time and the row's version, then delete
    await db.batch([
      db.prepare(
        `INSERT INTO search_tombstones (entity, id, version)
         VALUES (?4, ?2, max(?3, COALESCE((SELECT source_version FROM ${OWNERSHIP_TABLE} WHERE kind = ?1 AND id = ?2), 0)))
         ON CONFLICT(entity, id) DO UPDATE SET version = max(version, excluded.version)`,
      ).bind(kind, id, version, ownershipTombstone(kind)),
      ownershipDeleteStatement(db, kind, id),
      ...(kind === 'channel' ? channelAccessStatements(db, id, null, version) : []),
    ]);
    return 'removed';
  }
  const row = projectOwnership(kind, id, object);
  if (!row) return 'skipped';
  if (kind === 'channel') {
    // The channel's role rows move with it, in one batch
    await db.batch([ownershipUpsertStatement(db, row, now, version), ...channelAccessStatements(db, id, object, version)]);
    return 'upserted';
  }
  await ownershipUpsertStatement(db, row, now, version).run();
  return 'upserted';
}

/**
 * A write for `kind` failed. With the row's `id`, only that row is marked for
 * re-sync (ownership:dirty:<kind>:<id>): readers that need a complete index
 * treat the kind as incomplete until the heal has re-read it from R2, and a
 * rebuild pass in progress is not thrown away. Before #859 every failed write
 * deleted the complete marker and voided the pass; under steady writes and a
 * few transient D1 errors the pass never finished, and Studio's lists answered
 * 503 for every channel.
 *
 * Without an id, or when even the mark cannot be written, the whole kind is
 * marked incomplete: readers fall back to scanning R2 and the next ownership
 * pass (cron or self-heal) rebuilds it.
 *
 * @deprecated No write path calls this any more: a failed write is one
 * object's problem (recordIndexRepair in ./repairs, retried by the
 * 'search.repair-objects' admin job), never a mark that sends readers to R2.
 * Kept for workers built before the change during a rollout; marks they
 * leave are still drained by healDirtyOwnership.
 */
export async function invalidateOwnership(db: SearchDb, kind: OwnershipKind, now = Date.now(), id?: string): Promise<void> {
  if (id) {
    // No fallback to the whole kind: when even this mark fails the database is overloaded, and
    // voiding the rebuild in progress made it rewrite everything again (QA 2026-11-11, a loop).
    // The caller keeps the write durable another way (the processor's queue retry) or logs it.
    await db.prepare(
      `INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(ownershipDirtyKey(kind, id), String(now), now).run();
    return;
  }
  await db.batch([
    db.prepare('DELETE FROM search_meta WHERE key = ?').bind(ownershipCompleteKey(kind)),
    db.prepare(
      `INSERT INTO search_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(ownershipInvalidatedKey(kind), String(now), now),
  ]);
}

export type SafeOwnershipResult =
  | { ok: true; result: OwnershipSyncResult }
  /** `queued`: the object is recorded in index_repairs for the repair job (false: D1 refused that too) */
  | { ok: false; error: string; queued: boolean };

/**
 * syncOwnership that never throws. On failure the one object is recorded for
 * the repair job (index_repairs); the kind stays complete, so readers keep
 * using the index for every other object.
 */
export async function syncOwnershipSafely(
  db: SearchDb,
  kind: OwnershipKind,
  id: string,
  object: unknown,
  now = Date.now(),
  version = now,
  reason: IndexRepairReason = 'ownership-write',
): Promise<SafeOwnershipResult> {
  try {
    return { ok: true, result: await syncOwnership(db, kind, id, object, now, version) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let queued = false;
    try {
      await recordIndexRepair(db, { entity: kind, id, reason, error: message }, now);
      queued = true;
    } catch {
      queued = false;
    }
    return { ok: false, error: message, queued };
  }
}

/**
 * Apply a moderation outcome made outside api-videos (admin-api writes the
 * flags to R2 directly, then notifies the processor).
 */
export async function applyOwnershipModeration(
  db: SearchDb,
  kind: OwnershipKind,
  id: string,
  flags: { hidden?: boolean; deleted?: boolean },
  now = Date.now(),
): Promise<void> {
  const sets: string[] = [];
  if (flags.hidden) sets.push('is_hidden = 1');
  if (flags.deleted) sets.push('is_deleted = 1');
  if (!sets.length) return;
  await db.prepare(`UPDATE ${OWNERSHIP_TABLE} SET ${sets.join(', ')}, indexed_at = ? WHERE kind = ? AND id = ?`)
    .bind(now, kind, id).run();
}
