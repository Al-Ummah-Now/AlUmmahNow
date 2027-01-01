/**
 * `playlist-suggest.scan` (wiki AUN-PLAYLIST-SUGGEST): one channel, in bounded steps on the admin-jobs
 * queue (retry with backoff, DLQ, Errors › Retry, per-job state in videos admin › Jobs).
 *
 * 1. backfill: the channel's videos from the ownership index (keyset, 50 a step), each object read once
 *    and its keys refreshed; rows not seen in this pass are dropped at the end (purged videos).
 * 2. playlists: the channel's playlists (channelPlaylistIds, 25 a step) → playlist_suggest_memberships.
 * 3. group: buildGroups over the indexed key rows → playlist_suggest_groups.
 * A regroup (queued by the write hook) starts at step 2.
 */
import {
  can, channelRoleOf, featureGate, OWNERSHIP_TABLE, PLAYLIST_SUGGEST_SCAN, type AdminJob,
} from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { createJob, type JobOutcome } from '../admin/jobs';
import { channelPlaylistIds, PlaylistIndexIncomplete } from '../channelPlaylists';
import { readDuplicateChannel } from '../duplicates/access';
import { duplicateActorMayWork } from '../duplicates/jobs';
import { isSystemPlaylist, type WatchLaterPlaylist } from '../library';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import { findCopies } from './copies';
import { buildGroups, draftTitles, oneNameEach, type SuggestGroup } from './group';
import {
  channelSuggestVideoCount, clearSuggestChannel, groupIdFor, SUGGEST_KEYS_VERSION, indexSuggestVideo, readCandidateRows, readCopySources, readMemberships, readPreviews,
  SUGGEST_SYSTEM_ACTOR, type SuggestEnv, type SuggestVideo,
} from './store';

export interface SuggestScanEnv extends SuggestEnv {
  videos: R2Bucket;
  playlists: R2Bucket;
  channels?: R2Bucket;
}

const BACKFILL_PAGE = 50;
const PLAYLIST_PAGE = 25;

type Phase = 'backfill' | 'playlists' | 'group';

export async function runPlaylistSuggestScanStep(env: SuggestScanEnv, job: AdminJob): Promise<JobOutcome> {
  if (!(await featureGate(env, 'playlistSuggestions')).on) {
    return { done: false, params: job.params, result: job.result ?? {}, delaySeconds: 300, note: 'Feature is disabled' };
  }
  const params = { ...job.params };
  const channelId = typeof params.channelId === 'string' ? params.channelId : null;
  if (!channelId) return { done: true, result: { code: 'invalid_request' } };
  const db = env.SEARCH_DB;
  const processed = Number(job.result?.processed ?? 0);

  const channel = await readDuplicateChannel(env as never, channelId);
  if (!channel) {
    await clearSuggestChannel(db, channelId);
    return { done: true, result: { code: 'not_found', processed } };
  }
  if (job.actorId !== SUGGEST_SYSTEM_ACTOR) {
    if (!(await duplicateActorMayWork(env, job.actorId)) || !can(channelRoleOf(channel, job.actorId), 'playlist.manage')) {
      return { done: true, result: { code: 'forbidden', processed } };
    }
  }

  const phase: Phase = params.phase === 'playlists' || params.phase === 'group' ? params.phase : 'backfill';
  if (phase === 'backfill') return backfillStep(env, channelId, params, processed);
  if (phase === 'playlists') return playlistsStep(env, channelId, params, processed);
  // The channel read above may be minutes old by the write (a regroup waits out its window): read it again
  // just before, so a channel deleted meanwhile gets no group back (see groupChannel's fences)
  const written = await groupChannel(env, channelId, Date.now(), async () => !!(await readDuplicateChannel(env as never, channelId)), {
    // Only a scan that went through the backfill records its keys version (a regroup indexed only new writes)
    fullScan: params.full === true,
    channelNames: [channel.name, ...Object.values(channel.nameLocalized ?? {}), (channel as { handle?: unknown }).handle]
      .filter((n): n is string => typeof n === 'string' && n.trim() !== ''),
  });
  if (written === null) {
    await clearSuggestChannel(db, channelId);
    return { done: true, result: { code: 'not_found', processed } };
  }
  return { done: true, result: { processed } };
}

async function backfillStep(env: SuggestScanEnv, channelId: string, params: Record<string, unknown>, processed: number): Promise<JobOutcome> {
  const db = env.SEARCH_DB;
  const startedAt = typeof params.startedAt === 'number' ? params.startedAt : Date.now();
  const afterCreated = typeof params.afterCreated === 'number' ? params.afterCreated : -1;
  const afterId = typeof params.afterId === 'string' ? params.afterId : '';
  // idx_content_ownership_channel_feed (kind, channel_id, COALESCE(created_at, 0), id): one seek a page
  const rows = await db.prepare(`
    SELECT id, COALESCE(created_at, 0) AS created FROM ${OWNERSHIP_TABLE}
    WHERE kind = 'video' AND channel_id = ? AND (COALESCE(created_at, 0) > ? OR (COALESCE(created_at, 0) = ? AND id > ?))
    ORDER BY COALESCE(created_at, 0), id LIMIT ?
  `).bind(channelId, afterCreated, afterCreated, afterId, BACKFILL_PAGE).all<{ id: string; created: number }>();
  const page = rows.results ?? [];
  const videos = new R2Repository<SuggestVideo>(env.videos);
  for (const row of page) {
    const video = await videos.getObject(row.id);
    // A video moved away is indexed under its new channel by its own write
    await indexSuggestVideo(db, video && video.channelId === channelId ? video : null, row.id, startedAt + 1);
  }
  const next = processed + page.length;
  if (page.length === BACKFILL_PAGE) {
    const last = page[page.length - 1];
    return { done: false, params: { ...params, startedAt, afterCreated: Number(last.created), afterId: last.id }, result: { processed: next } };
  }
  // Rows this pass never touched belong to videos gone from the channel
  const stale = await db.prepare('SELECT video_id FROM playlist_suggest_videos WHERE channel_id = ? AND indexed_at <= ? LIMIT 500')
    .bind(channelId, startedAt).all<{ video_id: string }>();
  const ids = (stale.results ?? []).map((r) => r.video_id);
  if (ids.length) {
    await db.batch([
      db.prepare('DELETE FROM playlist_suggest_keys WHERE video_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)),
      db.prepare('DELETE FROM playlist_suggest_videos WHERE video_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)),
    ]);
    if (ids.length === 500) return { done: false, params: { ...params, startedAt, afterCreated, afterId }, result: { processed: next } };
  }
  return { done: false, params: { channelId, phase: 'playlists', full: true }, result: { processed: next } };
}

/** How long the playlists step waits for an incomplete playlist ownership index. */
export const INDEX_WAIT_SECONDS = 15;

async function playlistsStep(env: SuggestScanEnv, channelId: string, params: Record<string, unknown>, processed: number): Promise<JobOutcome> {
  const db = env.SEARCH_DB;
  let ids: string[];
  try {
    ids = await channelPlaylistIds(env, channelId);
  } catch (error) {
    if (error instanceof PlaylistIndexIncomplete) {
      // The read above queued the rebuild, which takes seconds on a channel's playlists: look again soon,
      // so a "Find suggestions" on a fresh index doesn't sit five minutes behind it
      return { done: false, params, result: { processed }, delaySeconds: INDEX_WAIT_SECONDS, note: 'Waiting for the playlist index rebuild' };
    }
    throw error;
  }
  const offset = typeof params.playlistOffset === 'number' ? params.playlistOffset : 0;
  const statements: D1PreparedStatement[] = [];
  if (offset === 0) statements.push(db.prepare('DELETE FROM playlist_suggest_memberships WHERE channel_id = ?').bind(channelId));
  const repo = new R2Repository<WatchLaterPlaylist & { title?: string; isHidden?: boolean }>(env.playlists);
  for (const id of ids.slice(offset, offset + PLAYLIST_PAGE)) {
    const playlist = await repo.getObject(id);
    if (!playlist || playlist.channelId !== channelId || playlist.isDeleted || playlist.isHidden || isSystemPlaylist(playlist)) continue;
    const videoIds = [...new Set((playlist.videos ?? []).filter((v): v is string => typeof v === 'string'))];
    for (let i = 0; i < videoIds.length; i += 20) {
      const chunk = videoIds.slice(i, i + 20);
      statements.push(db.prepare(
        `INSERT OR REPLACE INTO playlist_suggest_memberships (channel_id, video_id, playlist_id, title) VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}`,
      ).bind(...chunk.flatMap((v) => [channelId, v, id, playlist.title ?? ''])));
    }
  }
  if (statements.length) await db.batch(statements);
  if (offset + PLAYLIST_PAGE < ids.length) {
    return { done: false, params: { ...params, playlistOffset: offset + PLAYLIST_PAGE }, result: { processed } };
  }
  return { done: false, params: { channelId, phase: 'group', ...(params.full === true ? { full: true } : {}) }, result: { processed } };
}

/**
 * Materializes the channel's suggestions from its indexed keys. Returns the groups kept, or null when
 * `stillThere` says the channel went away while they were built (nothing is written then).
 *
 * The rows read here may be gone by the write: a video deleted (onSuggestVideoRemoved) or a channel
 * cleared (onSuggestChannelChanged) while this step ran. The write is fenced in the batch itself, which
 * D1 runs as one transaction: a group is written only while every member still has its video row in this
 * channel, and the scan state only while the channel still has any (when it had some at the read). So a
 * delete that lands before the batch leaves no group or state behind, and one after it removes them.
 */
export async function groupChannel(
  env: SuggestEnv, channelId: string, now = Date.now(), stillThere?: () => Promise<boolean>, opts: { fullScan?: boolean; channelNames?: string[] } = {},
): Promise<number | null> {
  const db = env.SEARCH_DB;
  const [rows, count, memberships, before] = await Promise.all([
    readCandidateRows(db, channelId), channelSuggestVideoCount(db, channelId), readMemberships(db, channelId),
    db.prepare(`SELECT g.group_key, g.member_ids, d.state FROM playlist_suggest_groups g
      LEFT JOIN playlist_suggest_decisions d ON d.channel_id = g.channel_id AND d.group_key = g.group_key
      WHERE g.channel_id = ?`).bind(channelId).all<{ group_key: string; member_ids: string; state: string | null }>(),
  ]);
  const playlistTitles = [...new Set([...memberships.values()].flatMap((ps) => ps.map((p) => p.title)).filter(Boolean))];
  // One copy of a video uploaded twice (D23), standing for all of them in the playlists too
  const copyOf = findCopies(await readCopySources(db, channelId, [...new Set(rows.map((r) => r.videoId))]));
  const inPlaylists = new Map<string, string[]>();
  for (const [video, ps] of memberships) {
    const offered = copyOf.get(video) ?? video;
    inPlaylists.set(offered, [...new Set([...(inPlaylists.get(offered) ?? []), ...ps.map((p) => p.id)])]);
  }
  const built = buildGroups(rows.filter((r) => !copyOf.has(r.videoId)), count - copyOf.size, inPlaylists, playlistTitles, opts.channelNames);
  const firsts = await readPreviews(db, channelId, built.map((g) => g.members[0].videoId));
  const named = oneNameEach(built.flatMap((group) => {
    const first = firsts.get(group.members[0].videoId);
    return first ? [{ group, titles: draftTitles(group, first) }] : [];
  }), new Map(rows.map((r) => [r.videoId, r.createdAt])));
  const groups = named.map(({ group }) => group);
  const statements: D1PreparedStatement[] = [];
  const keep: string[] = [];
  for (const { group, titles } of named) {
    const id = await groupIdFor(channelId, group.key);
    keep.push(id);
    const ids = group.members.map((m) => m.videoId);
    const revision = hex(await sha256(JSON.stringify(ids))).slice(0, 24);
    const numbers = group.kind === 'series' ? group.members.map((m) => m.num) : [];
    const members = JSON.stringify(ids);
    statements.push(db.prepare(`
      INSERT INTO playlist_suggest_groups (id, channel_id, group_key, kind, revision, title, title_en, title_ar, member_ids, numbers, member_count, updated_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM playlist_suggest_videos WHERE channel_id = ? AND video_id IN (SELECT value FROM json_each(?))) = ?
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, revision = excluded.revision, title = excluded.title,
        title_en = excluded.title_en, title_ar = excluded.title_ar, member_ids = excluded.member_ids, numbers = excluded.numbers,
        member_count = excluded.member_count, updated_at = excluded.updated_at
    `).bind(id, channelId, group.key, group.kind, revision, titles.title, titles.titleEn,
      titles.titleAr, members, JSON.stringify(numbers), ids.length, now, channelId, members, ids.length));
  }
  statements.push(...carryDismissals(db, channelId, before.results ?? [], groups));
  statements.push(db.prepare('DELETE FROM playlist_suggest_groups WHERE channel_id = ? AND id NOT IN (SELECT value FROM json_each(?))')
    .bind(channelId, JSON.stringify(keep)));
  // A regroup keeps the full-scan version it finds (0 on a channel never fully scanned), so the channel's
  // next Studio visit still starts the full scan that indexes the videos stored before (needsFullScan)
  statements.push(db.prepare(`INSERT INTO playlist_suggest_state (channel_id, last_scanned_at, full_scan_version)
    SELECT ?, ?, ? WHERE ? = 0 OR EXISTS (SELECT 1 FROM playlist_suggest_videos WHERE channel_id = ?)
    ON CONFLICT(channel_id) DO UPDATE SET last_scanned_at = excluded.last_scanned_at,
      full_scan_version = CASE WHEN excluded.full_scan_version > 0 THEN excluded.full_scan_version ELSE full_scan_version END`)
    .bind(channelId, new Date(now).toISOString(), opts.fullScan ? SUGGEST_KEYS_VERSION : 0, count, channelId));
  if (stillThere && !(await stillThere())) return null;
  await db.batch(statements);
  logger.debug('[PlaylistSuggest] Grouped a channel', { channelId, groups: keep.length });
  return keep.length;
}

/**
 * "Not now" stays "Not now" (D22): when a dismissed group's key is gone (a new way of grouping, a series
 * that got its season), its dismissal moves to the new groups most of whose videos it held. A group the
 * channel already had open keeps its own state, and a dismissal taken back meanwhile does not move.
 */
function carryDismissals(
  db: D1Database, channelId: string, before: readonly { group_key: string; member_ids: string; state: string | null }[], groups: readonly SuggestGroup[],
): D1PreparedStatement[] {
  const now = new Set(groups.map((g) => g.key));
  const had = new Set(before.map((g) => g.group_key));
  const fresh = groups.filter((g) => !had.has(g.key));
  return before.filter((g) => g.state === 'dismissed' && !now.has(g.group_key)).flatMap((old) => {
    const videos = new Set(JSON.parse(old.member_ids) as string[]);
    const heirs = fresh.filter((g) => g.members.filter((m) => videos.has(m.videoId)).length * 2 > g.members.length);
    if (!heirs.length) return [];
    return [
      ...heirs.map((g) => db.prepare(`INSERT INTO playlist_suggest_decisions (channel_id, group_key, state, playlist_id, actor_id, decided_at)
        SELECT channel_id, ?, state, playlist_id, actor_id, decided_at FROM playlist_suggest_decisions
        WHERE channel_id = ? AND group_key = ? AND state = 'dismissed'
        ON CONFLICT(channel_id, group_key) DO NOTHING`).bind(g.key, channelId, old.group_key)),
      db.prepare("DELETE FROM playlist_suggest_decisions WHERE channel_id = ? AND group_key = ? AND state = 'dismissed'").bind(channelId, old.group_key),
    ];
  });
}

/** A full scan for one channel: by a creator (Find suggestions) or by the system (a stale visit). */
export async function queueSuggestScan(env: SuggestEnv, channelId: string, actorId: string, idempotencyKey: string): Promise<AdminJob> {
  const id = hex(await sha256(JSON.stringify([PLAYLIST_SUGGEST_SCAN, channelId, actorId, idempotencyKey])));
  return createJob(env, {
    id, kind: PLAYLIST_SUGGEST_SCAN, targetKind: 'channel', targetId: channelId, actorId,
    params: { channelId, phase: 'backfill' },
  });
}
