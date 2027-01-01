/**
 * Suggested playlists (wiki AUN-PLAYLIST-SUGGEST): the search D1 tables (migration 0163). Every read
 * is an indexed seek on one channel; nothing lists a bucket.
 */
import {
  featureGate, isInternalVideoKey, isShort, isVideoReady, isVideoRemoved, videoVisibility,
  PLAYLIST_SUGGEST_MIN_MEMBERS, PLAYLIST_SUGGEST_SCAN,
  type PlaylistSuggestionMember, type VideoObject, type VideoVisibilityFields,
} from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { createJob, type JobEnv } from '../admin/jobs';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { videoKeys, type SuggestKey } from './keys';
import type { CopySource } from './copies';
import type { KeyRow } from './group';
import { sameNumbering } from './seasons';

export type SuggestVideo = VideoObject & VideoVisibilityFields & {
  abandoned?: unknown;
  tags?: string[];
};

/** What Studio shows of a member, kept with its keys so lists never read the bucket. */
export interface StoredPreview {
  title: string;
  titleEn: string | null;
  titleAr: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  isShort: boolean;
  visibility: 'public' | 'unlisted' | 'private';
  isDraft: boolean;
  scheduledPublishAt: string | null;
  tags: string[];
}

/** D9: the channel's own finished, unremoved videos; private, unlisted, drafts and scheduled included. */
export function eligibleSuggestVideo(video: SuggestVideo | null | undefined): video is SuggestVideo {
  return !!video?.id && !!video.channelId && !isInternalVideoKey(video.id) && !isVideoRemoved(video) && isVideoReady(video) &&
    !video.abandoned && !video.csamTakedown && !(Array.isArray(video.suspensionHolds) && video.suspensionHolds.length > 0);
}

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

export function previewOf(video: SuggestVideo): StoredPreview {
  const duration = typeof video.duration === 'number' && Number.isFinite(video.duration) && video.duration >= 0 ? video.duration : null;
  const scheduled = (video as { scheduledPublishAt?: unknown }).scheduledPublishAt;
  return {
    title: video.title ?? '',
    titleEn: text(video.titleLocalized?.en),
    titleAr: text(video.titleLocalized?.ar),
    thumbnailUrl: text(video.thumbnailUrl),
    durationSeconds: duration,
    isShort: isShort(video as never),
    visibility: videoVisibility(video),
    isDraft: video.isDraft === true,
    scheduledPublishAt: typeof scheduled === 'string' && !Number.isNaN(Date.parse(scheduled)) ? new Date(scheduled).toISOString() : null,
    tags: Array.isArray(video.tags) ? video.tags.filter((t): t is string => typeof t === 'string').slice(0, 30) : [],
  };
}

export function keysOf(video: SuggestVideo): SuggestKey[] {
  const p = previewOf(video);
  return videoKeys({ titles: [p.title, p.titleEn ?? '', p.titleAr ?? '', ...Object.values(video.titleLocalized ?? {})], tags: p.tags });
}

function createdMs(video: SuggestVideo): number {
  const at = Date.parse(String(video.createdAt ?? ''));
  return Number.isFinite(at) ? at : 0;
}

/** D1 allows 100 bound parameters a statement; rows of 5 values go 15 at a time. */
const INSERT_CHUNK = 15;

type IndexedRow = { input_revision: string; channel_id: string } | null;

const readIndexed = (db: D1Database, videoId: string) =>
  db.prepare('SELECT input_revision, channel_id FROM playlist_suggest_videos WHERE video_id = ?').bind(videoId).first<NonNullable<IndexedRow>>();

/**
 * Refreshes one video's keys when its input changed. Returns true when its channel's groups may have
 * changed (keys written or removed).
 *
 * `touch` marks an unchanged row as seen at `now`: the backfill needs it (rows it never touched are
 * swept as gone). The write hook passes false, so a save that changed nothing here writes nothing,
 * and passes the row it already read.
 */
export async function indexSuggestVideo(
  db: D1Database, video: SuggestVideo | null, videoId: string, now = Date.now(),
  opts: { touch?: boolean; existing?: IndexedRow } = {},
): Promise<boolean> {
  if (!eligibleSuggestVideo(video)) return opts.existing === null ? false : removeSuggestVideo(db, videoId);
  const preview = previewOf(video);
  const keys = keysOf(video);
  const created = createdMs(video);
  const revision = hex(await sha256(JSON.stringify([video.channelId, preview, keys, created])));
  const existing = opts.existing !== undefined ? opts.existing : await readIndexed(db, video.id);
  if (existing?.input_revision === revision) {
    if (opts.touch !== false) {
      await db.prepare('UPDATE playlist_suggest_videos SET indexed_at = ? WHERE video_id = ?').bind(now, video.id).run();
    }
    return false;
  }
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM playlist_suggest_keys WHERE video_id = ?').bind(video.id),
    db.prepare(`INSERT INTO playlist_suggest_videos (video_id, channel_id, input_revision, preview_json, created_at, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET channel_id = excluded.channel_id, input_revision = excluded.input_revision,
        preview_json = excluded.preview_json, created_at = excluded.created_at, indexed_at = excluded.indexed_at`)
      .bind(video.id, video.channelId, revision, JSON.stringify(preview), created, now),
  ];
  for (let i = 0; i < keys.length; i += INSERT_CHUNK) {
    const chunk = keys.slice(i, i + INSERT_CHUNK);
    statements.push(db.prepare(
      `INSERT OR REPLACE INTO playlist_suggest_keys (channel_id, key, video_id, num, created_at) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
    ).bind(...chunk.flatMap((k) => [video.channelId, k.key, video.id, k.num, created])));
  }
  await db.batch(statements);
  return true;
}

/**
 * A video's rows, and every group of its channel that lists it, in one batch. The group goes now, not
 * at the channel's next regroup (up to REGROUP_WINDOW_SECONDS away): a suggestion never names a video
 * that is gone, and a deleted channel's last video leaves no group behind. The regroup this queues
 * rebuilds what the rest of the channel still makes.
 */
function removeVideoStatements(db: D1Database, videoId: string, channelId: string | null | undefined): D1PreparedStatement[] {
  const statements = [
    db.prepare('DELETE FROM playlist_suggest_keys WHERE video_id = ?').bind(videoId),
    db.prepare('DELETE FROM playlist_suggest_videos WHERE video_id = ?').bind(videoId),
    db.prepare('DELETE FROM playlist_suggest_memberships WHERE video_id = ?').bind(videoId),
  ];
  if (channelId) {
    // idx_playlist_suggest_groups_channel: one channel's groups, member lists read in place
    statements.push(db.prepare('DELETE FROM playlist_suggest_groups WHERE channel_id = ? AND EXISTS (SELECT 1 FROM json_each(member_ids) WHERE value = ?)')
      .bind(channelId, videoId));
  }
  return statements;
}

export async function removeSuggestVideo(db: D1Database, videoId: string): Promise<boolean> {
  const had = await db.prepare('SELECT channel_id FROM playlist_suggest_videos WHERE video_id = ?').bind(videoId).first<{ channel_id: string }>();
  if (!had) return false;
  await db.batch(removeVideoStatements(db, videoId, had.channel_id));
  return true;
}

/**
 * The delete hook (lib/search/sync.ts): a video object removed from the bucket. Its rows go whether
 * or not the switch is on, so nothing outlives the video. Never throws.
 */
export async function onSuggestVideoRemoved(env: Pick<SuggestEnv, 'SEARCH_DB'>, videoId: string): Promise<void> {
  if (!env.SEARCH_DB || !videoId || isInternalVideoKey(videoId)) return;
  try {
    const row = await env.SEARCH_DB.prepare('SELECT channel_id FROM playlist_suggest_videos WHERE video_id = ?').bind(videoId).first<{ channel_id: string }>();
    await env.SEARCH_DB.batch(removeVideoStatements(env.SEARCH_DB, videoId, row?.channel_id));
    if (row?.channel_id) await queueRegroup(env as SuggestEnv, row.channel_id);
  } catch (error) {
    logger.warn('[PlaylistSuggest] Could not remove a video', { videoId, error });
  }
}

/** Every row of one channel: its keys, videos, memberships, groups, decisions and scan state. */
export async function clearSuggestChannel(db: D1Database, channelId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM playlist_suggest_keys WHERE channel_id = ?').bind(channelId),
    db.prepare('DELETE FROM playlist_suggest_videos WHERE channel_id = ?').bind(channelId),
    db.prepare('DELETE FROM playlist_suggest_memberships WHERE channel_id = ?').bind(channelId),
    db.prepare('DELETE FROM playlist_suggest_groups WHERE channel_id = ?').bind(channelId),
    // A gone channel keeps no decisions (who dismissed what) and no scan state either
    db.prepare('DELETE FROM playlist_suggest_decisions WHERE channel_id = ?').bind(channelId),
    db.prepare('DELETE FROM playlist_suggest_state WHERE channel_id = ?').bind(channelId),
  ]);
}

/**
 * The channel hook (lib/search/sync.ts): a channel deleted from the bucket (null) or marked deleted
 * takes its rows with it at once, not at its next scan step. A regroup already queued for it finds the
 * channel gone and writes nothing (scan-job.ts). Never throws.
 */
export async function onSuggestChannelChanged(env: Pick<SuggestEnv, 'SEARCH_DB'>, channelId: string, channel: { isDeleted?: unknown } | null): Promise<void> {
  if (!env.SEARCH_DB || !channelId || (channel && channel.isDeleted !== true)) return;
  try {
    await clearSuggestChannel(env.SEARCH_DB, channelId);
  } catch (error) {
    logger.warn('[PlaylistSuggest] Could not clear a deleted channel', { channelId, error });
  }
}

/** A playlist as the membership rows see it (D8: a group a playlist already holds is hidden). */
export interface SuggestPlaylist {
  id?: string;
  channelId?: string;
  title?: string;
  videos?: unknown[];
  isDeleted?: boolean;
  isHidden?: boolean;
  type?: string;
}

const MEMBERSHIP_CHUNK = 20;

/**
 * The playlist hook (lib/search/sync.ts): keeps the playlist's membership rows equal to the playlist,
 * so a deleted, hidden or emptied playlist leaves none behind and the channel regroups on a change.
 * `playlist` is null when the object was deleted. `isListed` says whether it counts (not a system
 * playlist). One read when nothing changed. Never throws.
 */
export async function onSuggestPlaylistWritten(
  env: SuggestEnv, playlistId: string, playlist: SuggestPlaylist | null, isListed: (p: SuggestPlaylist) => boolean,
): Promise<void> {
  if (!env.SEARCH_DB || !playlistId) return;
  try {
    const db = env.SEARCH_DB;
    const { results } = await db.prepare('SELECT channel_id, video_id, title FROM playlist_suggest_memberships WHERE playlist_id = ?')
      .bind(playlistId).all<{ channel_id: string; video_id: string; title: string }>();
    const had = results ?? [];
    const counts = !!playlist?.channelId && !playlist.isDeleted && !playlist.isHidden && isListed(playlist) &&
      (await featureGate(env, 'playlistSuggestions')).on;
    const title = playlist?.title ?? '';
    const videoIds = counts ? [...new Set((playlist!.videos ?? []).filter((v): v is string => typeof v === 'string'))] : [];
    const channelId = counts ? playlist!.channelId! : null;
    const same = had.length === videoIds.length && had.every((r) => r.channel_id === channelId && r.title === title) &&
      new Set(had.map((r) => r.video_id)).size === videoIds.length && videoIds.every((v) => had.some((r) => r.video_id === v));
    if (same) return;
    const statements: D1PreparedStatement[] = [db.prepare('DELETE FROM playlist_suggest_memberships WHERE playlist_id = ?').bind(playlistId)];
    for (let i = 0; i < videoIds.length; i += MEMBERSHIP_CHUNK) {
      const chunk = videoIds.slice(i, i + MEMBERSHIP_CHUNK);
      statements.push(db.prepare(
        `INSERT OR REPLACE INTO playlist_suggest_memberships (channel_id, video_id, playlist_id, title) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}`,
      ).bind(...chunk.flatMap((v) => [channelId, v, playlistId, title])));
    }
    await db.batch(statements);
    const channels = new Set([...had.map((r) => r.channel_id), channelId].filter((c): c is string => !!c));
    if ((await featureGate(env, 'playlistSuggestions')).on) for (const c of channels) await queueRegroup(env, c);
  } catch (error) {
    logger.warn('[PlaylistSuggest] Could not update a playlist\'s rows', { playlistId, error });
  }
}

/** Regroups wait this long, so a batch upload is one job (the id is per window). */
const REGROUP_WINDOW_SECONDS = 600;

export interface SuggestEnv extends JobEnv {
  SEARCH_DB: D1Database;
  FEATURES_FORCE_OFF?: string;
  [binding: string]: unknown;
}

/** The write hook (lib/search/sync.ts): the video just written, decoded. Never throws. */
export async function onSuggestVideoWritten(env: SuggestEnv, raw: unknown): Promise<void> {
  const video = raw as SuggestVideo | null;
  if (!env.SEARCH_DB || !video?.id || isInternalVideoKey(video.id)) return;
  try {
    if (!(await featureGate(env, 'playlistSuggestions')).on) return;
    // One read on an unchanged save; the backfill, not this hook, marks rows as seen
    const before = await readIndexed(env.SEARCH_DB, video.id);
    if (!(await indexSuggestVideo(env.SEARCH_DB, video, video.id, Date.now(), { touch: false, existing: before }))) return;
    const channels = new Set([before?.channel_id, video.channelId].filter((c): c is string => !!c));
    for (const channelId of channels) await queueRegroup(env, channelId);
  } catch (error) {
    logger.warn('[PlaylistSuggest] Could not index a video', { videoId: video.id, error });
  }
}

export async function queueRegroup(env: SuggestEnv, channelId: string, now = Date.now()): Promise<void> {
  if (!env.ADMIN_JOBS_QUEUE) return;
  const window = Math.floor(now / (REGROUP_WINDOW_SECONDS * 1000));
  const id = hex(await sha256(JSON.stringify([PLAYLIST_SUGGEST_SCAN, 'regroup', channelId, window])));
  await createJob(env, {
    id, kind: PLAYLIST_SUGGEST_SCAN, targetKind: 'channel', targetId: channelId, actorId: SUGGEST_SYSTEM_ACTOR,
    params: { channelId, phase: 'playlists' },
    delaySeconds: REGROUP_WINDOW_SECONDS - Math.floor((now / 1000) % REGROUP_WINDOW_SECONDS),
  });
}

export const SUGGEST_SYSTEM_ACTOR = 'playlist-suggest-system';

/** Candidate keys a regroup reads, and rows in all (bounds one step's work). */
const GROUP_KEYS_MAX = 200;
const GROUP_ROWS_MAX = 50_000;
/**
 * Season and episode keys (`t:<series> | <subtitle>`, D17; seasons.ts, D21) are read whatever their size:
 * one video of a season says its series part is shared, and a season too small to suggest says its videos
 * belong to no other group. They don't count against GROUP_KEYS_MAX: a channel with more subtitles than
 * that lost some, and the videos behind them fell into a group of the bare series name (2026-12-31).
 */
const SEASON_KEY_SQL = "(key LIKE 't:%' AND instr(key, ' | ') > 0) OR instr(key, ' @') > 0 OR instr(key, ' || ') > 0";

export async function readCandidateRows(db: D1Database, channelId: string): Promise<KeyRow[]> {
  type Row = { key: string; video_id: string; num: number | null; created_at: number };
  const keys = await db.prepare(`
    SELECT key FROM playlist_suggest_keys WHERE channel_id = ? AND NOT (${SEASON_KEY_SQL})
    GROUP BY key HAVING COUNT(*) >= ? ORDER BY COUNT(*) DESC, key LIMIT ?
  `).bind(channelId, PLAYLIST_SUGGEST_MIN_MEMBERS, GROUP_KEYS_MAX).all<{ key: string }>();
  const list = (keys.results ?? []).map((r) => r.key);
  const [rows, seasons] = await Promise.all([
    db.prepare(`
      SELECT key, video_id, num, created_at FROM playlist_suggest_keys
      WHERE channel_id = ? AND key IN (SELECT value FROM json_each(?)) LIMIT ?
    `).bind(channelId, JSON.stringify(list), GROUP_ROWS_MAX).all<Row>(),
    db.prepare(`
      SELECT key, video_id, num, created_at FROM playlist_suggest_keys WHERE channel_id = ? AND (${SEASON_KEY_SQL}) LIMIT ?
    `).bind(channelId, GROUP_ROWS_MAX).all<Row>(),
  ]);
  return [...(rows.results ?? []), ...(seasons.results ?? [])].map(toKeyRow);
}

function toKeyRow(r: { key: string; video_id: string; num: number | null; created_at: number }): KeyRow {
  return { key: r.key, videoId: r.video_id, num: r.num ?? null, createdAt: Number(r.created_at) || 0 };
}

/** Key rows of these videos (a playlist's or the picker's seed), and every row of their keys in the channel. */
export async function readRowsForVideos(db: D1Database, channelId: string, videoIds: readonly string[]): Promise<{ own: KeyRow[]; channel: KeyRow[] }> {
  if (!videoIds.length) return { own: [], channel: [] };
  const own = await db.prepare(`
    SELECT key, video_id, num, created_at FROM playlist_suggest_keys
    WHERE channel_id = ? AND video_id IN (SELECT value FROM json_each(?))
  `).bind(channelId, JSON.stringify(videoIds)).all<{ key: string; video_id: string; num: number | null; created_at: number }>();
  const ownRows = (own.results ?? []).map(toKeyRow);
  // The keys most of these videos share, at most 8: those two or more share, then the rest (series first in each)
  const counts = new Map<string, number>();
  for (const r of ownRows) counts.set(r.key, (counts.get(r.key) ?? 0) + 1);
  const keys = [...counts].sort((a, b) => Number(b[1] > 1) - Number(a[1] > 1) || Number(b[0].startsWith('s:')) - Number(a[0].startsWith('s:')) || b[1] - a[1]).slice(0, 8).map(([k]) => k);
  if (!keys.length) return { own: ownRows, channel: [] };
  const channel = await db.prepare(`
    SELECT key, video_id, num, created_at FROM playlist_suggest_keys
    WHERE channel_id = ? AND key IN (SELECT value FROM json_each(?)) LIMIT 5000
  `).bind(channelId, JSON.stringify([...new Set(keys.flatMap(sameNumbering))])).all<{ key: string; video_id: string; num: number | null; created_at: number }>();
  return { own: ownRows, channel: (channel.results ?? []).map(toKeyRow) };
}

export async function channelSuggestVideoCount(db: D1Database, channelId: string): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM playlist_suggest_videos WHERE channel_id = ?').bind(channelId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function readMemberships(db: D1Database, channelId: string, videoIds?: readonly string[]): Promise<Map<string, { id: string; title: string }[]>> {
  const rows = videoIds
    ? await db.prepare('SELECT video_id, playlist_id, title FROM playlist_suggest_memberships WHERE channel_id = ? AND video_id IN (SELECT value FROM json_each(?))')
      .bind(channelId, JSON.stringify(videoIds)).all<{ video_id: string; playlist_id: string; title: string }>()
    : await db.prepare('SELECT video_id, playlist_id, title FROM playlist_suggest_memberships WHERE channel_id = ?')
      .bind(channelId).all<{ video_id: string; playlist_id: string; title: string }>();
  const out = new Map<string, { id: string; title: string }[]>();
  for (const r of rows.results ?? []) out.set(r.video_id, [...(out.get(r.video_id) ?? []), { id: r.playlist_id, title: r.title }]);
  return out;
}

/** Playlists a member's chips name; the web shows this many per video */
const NAMED_PER_VIDEO = 2;
/** A bound on the playlists read for one answer; the others show their base title */
const NAMED_MAX = 40;

/** The memberships with the shown playlists' names per language (the rows keep the base title only). */
export async function withPlaylistNames(
  env: { playlists: R2Bucket }, memberships: Map<string, { id: string; title: string }[]>,
): Promise<Map<string, PlaylistSuggestionMember['playlists']>> {
  const ids = [...new Set([...memberships.values()].flatMap((ps) => ps.slice(0, NAMED_PER_VIDEO).map((p) => p.id)))].slice(0, NAMED_MAX);
  const repo = new R2Repository<{ id: string; titleLocalized?: Record<string, string> }>(env.playlists);
  const names = new Map(await Promise.all(ids.map(async (id) => {
    const playlist = await repo.getObject(id).catch((error: unknown) => {
      logger.warn('[PlaylistSuggest] Playlist names not read', { playlistId: id, error });
      return null;
    });
    return [id, playlist?.titleLocalized] as const;
  })));
  return new Map([...memberships].map(([video, ps]) => [video, ps.map((p) => {
    const titleLocalized = names.get(p.id);
    return titleLocalized ? { ...p, titleLocalized } : p;
  })]));
}

export async function readPreviews(db: D1Database, channelId: string, videoIds: readonly string[]): Promise<Map<string, StoredPreview>> {
  const out = new Map<string, StoredPreview>();
  for (let i = 0; i < videoIds.length; i += 500) {
    const rows = await db.prepare('SELECT video_id, preview_json FROM playlist_suggest_videos WHERE channel_id = ? AND video_id IN (SELECT value FROM json_each(?))')
      .bind(channelId, JSON.stringify(videoIds.slice(i, i + 500))).all<{ video_id: string; preview_json: string }>();
    for (const r of rows.results ?? []) {
      try { out.set(r.video_id, JSON.parse(r.preview_json) as StoredPreview); } catch { /* a bad row is left out; the next write rewrites it */ }
    }
  }
  return out;
}

/** What tells copies of one video apart from other videos (copies.ts), without the rest of their previews. */
export async function readCopySources(db: D1Database, channelId: string, videoIds: readonly string[]): Promise<CopySource[]> {
  const out: CopySource[] = [];
  for (let i = 0; i < videoIds.length; i += 1000) {
    const rows = await db.prepare(`
      SELECT video_id, created_at, json_extract(preview_json, '$.title') AS title, json_extract(preview_json, '$.titleEn') AS title_en,
        json_extract(preview_json, '$.titleAr') AS title_ar, json_extract(preview_json, '$.durationSeconds') AS duration,
        json_extract(preview_json, '$.isShort') AS is_short, json_extract(preview_json, '$.visibility') AS visibility,
        json_extract(preview_json, '$.isDraft') AS is_draft
      FROM playlist_suggest_videos WHERE channel_id = ? AND video_id IN (SELECT value FROM json_each(?))
    `).bind(channelId, JSON.stringify(videoIds.slice(i, i + 1000))).all<{
      video_id: string; created_at: number; title: string | null; title_en: string | null; title_ar: string | null; duration: number | null;
      is_short: number; visibility: string; is_draft: number;
    }>();
    for (const r of rows.results ?? []) {
      out.push({
        id: r.video_id, title: r.title ?? '', titleEn: r.title_en, titleAr: r.title_ar, durationSeconds: r.duration,
        isShort: !!r.is_short, listed: r.visibility === 'public' && !r.is_draft, createdAt: Number(r.created_at) || 0,
      });
    }
  }
  return out;
}

export function toMember(id: string, preview: StoredPreview, num: number | null, playlists: PlaylistSuggestionMember['playlists']): PlaylistSuggestionMember {
  return {
    id, title: preview.title, titleEn: preview.titleEn, titleAr: preview.titleAr, thumbnailUrl: preview.thumbnailUrl,
    durationSeconds: preview.durationSeconds, number: num, isShort: preview.isShort, visibility: preview.visibility,
    isDraft: preview.isDraft, scheduledPublishAt: preview.scheduledPublishAt, playlists,
  };
}

export async function groupIdFor(channelId: string, groupKey: string): Promise<string> {
  return hex(await sha256(JSON.stringify(['playlist-suggestion', channelId, groupKey]))).slice(0, 32);
}

export async function lastScannedAt(db: D1Database, channelId: string): Promise<string | null> {
  return (await scanState(db, channelId))?.lastScannedAt ?? null;
}

/**
 * The version of the keys a full scan (backfill) writes. A channel whose last full scan wrote an older
 * one, or that never had one, gets a full scan at its next Studio visit (migration 0167). 2: season keys
 * (D17, D18) and full-scan tracking (D20), 2026-12-15. 3: numbered seasons and episodes (D21), 2026-12-31. 4: the same keys
 * grouped without the channel's own name (D22), 2026-12-31. 5: the same keys grouped with one copy of a video
 * uploaded twice, and no two suggestions of one name (D23), 2026-12-31.
 */
export const SUGGEST_KEYS_VERSION = 5;

export interface ScanState {
  lastScannedAt: string;
  /** 0: no full scan yet (only regroups after uploads, which index only the videos they wrote) */
  fullScanVersion: number;
}

export async function scanState(db: D1Database, channelId: string): Promise<ScanState | null> {
  const row = await db.prepare('SELECT last_scanned_at, full_scan_version FROM playlist_suggest_state WHERE channel_id = ?')
    .bind(channelId).first<{ last_scanned_at: string; full_scan_version: number | null }>();
  return row ? { lastScannedAt: row.last_scanned_at, fullScanVersion: Number(row.full_scan_version ?? 0) } : null;
}

/** Whether a Studio visit should start a full scan: never fully scanned, scanned with older keys, or stale. */
export function needsFullScan(state: ScanState | null, staleDays: number, now = Date.now()): boolean {
  if (!state || state.fullScanVersion < SUGGEST_KEYS_VERSION) return true;
  return now - Date.parse(state.lastScannedAt) > staleDays * 86_400_000;
}
