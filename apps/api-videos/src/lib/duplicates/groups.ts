import {
  can, channelRoleOf, classifyVideoFormat, videoVisibility, type DuplicateConfidence, type DuplicateGroup,
  type DuplicateGroupSummary, type DuplicateSignal, type DuplicateVideo,
} from '@al-ummah/shared-types';
import { channelPlaylistIds } from '../channelPlaylists';
import { canOnVideo } from '../channelAccess';
import { hex, sha256 } from '../attestation/encoding';
import { isSystemPlaylist, type WatchLaterPlaylist } from '../library';
import R2Repository from '../r2Repo';
import { readDuplicateChannel } from './access';
import { compareDuplicateKeepers, matchDuplicateEvidence, type DuplicateEvidence } from './evidence';
import { CROSS_CHANNEL_SCOPE, localGroupScope } from './group-index';
import { eligibleDuplicateVideo, type EvidenceVideo } from './index-evidence';
import type { DuplicateJobEnv } from './jobs';

export interface DuplicateActor {
  id: string;
  staff: boolean;
  staffMayRemove?: boolean;
}

interface GroupRow {
  id: string;
  scope_key: string;
  channel_id: string | null;
  confidence: DuplicateConfidence;
  pinned_keeper_id: string | null;
  pinned_revision: string | null;
}

interface MemberRow {
  video_id: string;
  channel_id: string;
  evidence_revision: string;
  evidence_json: string;
}

interface GroupOptions {
  channelId?: string;
  confidence?: DuplicateConfidence;
  crossChannel?: boolean;
  cursor?: string;
  limit: number;
}

export function videoPreview(video: EvidenceVideo) {
  return {
    id: video.id, title: video.title, titleEn: video.titleLocalized?.en ?? null,
    titleAr: video.titleLocalized?.ar ?? null, thumbnailUrl: video.thumbnailUrl || null,
    durationSeconds: video.duration ?? null,
  };
}

async function playlistViews(env: DuplicateJobEnv, channelId: string, videoIds: Set<string>) {
  const matches = new Map<string, DuplicateVideo['playlists']>();
  let ids: string[];
  try {
    ids = await channelPlaylistIds(env, channelId);
  } catch {
    return matches;
  }
  const repo = new R2Repository<WatchLaterPlaylist>(env.playlists);
  for (const id of ids) {
    const playlist = await repo.getObject(id);
    if (!playlist || playlist.channelId !== channelId || playlist.isDeleted || playlist.isHidden || isSystemPlaylist(playlist)) continue;
    for (const videoId of new Set(playlist.videos)) {
      if (!videoIds.has(videoId)) continue;
      const existing = matches.get(videoId) ?? [];
      existing.push({
        id, title: playlist.title, titleEn: playlist.titleLocalized?.en ?? null,
        titleAr: playlist.titleLocalized?.ar ?? null,
      });
      matches.set(videoId, existing);
    }
  }
  return matches;
}

async function materializeGroup(env: DuplicateJobEnv, actor: DuplicateActor, row: GroupRow, detailed: boolean, omitVideoId?: string): Promise<DuplicateGroup | null> {
  const crossChannel = row.scope_key === CROSS_CHANNEL_SCOPE;
  if (!actor.staff && (!row.channel_id || row.scope_key !== localGroupScope(row.channel_id, false))) return null;
  if (actor.staff && !crossChannel && (!row.channel_id || row.scope_key !== localGroupScope(row.channel_id, true))) return null;
  const db = env.SEARCH_DB;
  const members = await db.prepare(`
    SELECT m.video_id, m.channel_id, m.evidence_revision, e.evidence_json
    FROM duplicate_group_members m JOIN duplicate_evidence e
      ON e.video_id = m.video_id AND e.evidence_revision = m.evidence_revision
    WHERE m.group_id = ? ORDER BY m.video_id LIMIT 101
  `).bind(row.id).all<MemberRow>();
  if (members.results.length < 2) return null;
  const channelCache = new Map<string, Awaited<ReturnType<typeof readDuplicateChannel>>>();
  const active = new Map<string, { source: MemberRow; video: DuplicateVideo }>();
  for (const member of members.results) {
    if (member.video_id === omitVideoId) continue;
    if (row.channel_id && member.channel_id !== row.channel_id) continue;
    if (!channelCache.has(member.channel_id)) channelCache.set(member.channel_id, await readDuplicateChannel(env, member.channel_id));
    const channel = channelCache.get(member.channel_id);
    if (!channel || (!actor.staff && !can(channelRoleOf(channel, actor.id), 'video.view_private'))) continue;
    const video = await new R2Repository<EvidenceVideo>(env.videos).getObject(member.video_id);
    if (!video || video.channelId !== member.channel_id || !eligibleDuplicateVideo(video)) continue;
    active.set(video.id, {
      source: member,
      video: {
        ...videoPreview(video), channelId: member.channel_id, channelName: channel.name ?? '',
        channelNameEn: channel.nameLocalized?.en ?? null, channelNameAr: channel.nameLocalized?.ar ?? null,
        format: classifyVideoFormat(video).format,
        sizeBytes: video.fileSize ?? null, views: video.views ?? 0,
        uploadedAt: video.dateCreated, publishedAt: video.publishedAt ?? null,
        visibility: videoVisibility(video), isDraft: video.isDraft === true,
        scheduledPublishAt: video.scheduledPublishDate ?? null,
        hasChapters: !!video.chapters?.chapters?.length, captionLanguages: video.subtitleLanguages ?? [],
        playlists: [],
        canRemove: !crossChannel && (actor.staff
          ? actor.staffMayRemove === true : await canOnVideo(env, video, actor.id, 'video.delete')),
      },
    });
  }

  const dismissed = await db.prepare(`
    SELECT d.left_id, d.right_id FROM duplicate_pair_decisions d
    JOIN duplicate_group_members l ON l.video_id = d.left_id AND l.group_id = ?
    JOIN duplicate_group_members r ON r.video_id = d.right_id AND r.group_id = ?
    WHERE d.scope_key = ? AND d.dismissed_at IS NOT NULL
  `).bind(row.id, row.id, row.scope_key).all<{ left_id: string; right_id: string }>();
  const hidden = new Set(dismissed.results.map(({ left_id, right_id }) => JSON.stringify([left_id, right_id])));
  const available = [...active.values()];
  const matched = new Set<string>();
  const matches: DuplicateGroup['matches'] = [];
  for (const [index, left] of available.entries()) {
    const leftEvidence = JSON.parse(left.source.evidence_json) as DuplicateEvidence;
    for (const right of available.slice(index + 1)) {
      if (crossChannel && left.video.channelId === right.video.channelId) continue;
      if (hidden.has(JSON.stringify([left.video.id, right.video.id]))) continue;
      const match = matchDuplicateEvidence(leftEvidence, JSON.parse(right.source.evidence_json) as DuplicateEvidence);
      if (!match || match.confidence !== row.confidence) continue;
      matched.add(left.video.id);
      matched.add(right.video.id);
      matches.push({ leftId: left.video.id, rightId: right.video.id, ...match });
    }
  }
  if (!matches.length) return null;
  const videos = available.filter(({ video }) => matched.has(video.id)).map(({ video }) => video).sort(compareDuplicateKeepers);
  const revisionBase = hex(await sha256(JSON.stringify([
    row.id, matches, videos.map((video) => [video.id, active.get(video.id)?.source.evidence_revision, video.visibility, video.isDraft, video.scheduledPublishAt]),
  ])));
  const pinnedKeeperId = row.pinned_revision?.startsWith(revisionBase + ':') && row.pinned_keeper_id && matched.has(row.pinned_keeper_id)
    ? row.pinned_keeper_id : null;
  const revision = revisionBase + ':' + (row.pinned_revision?.startsWith(revisionBase + ':') ? row.pinned_revision.split(':')[1] : '0');
  const keeper = videos.find((video) => video.id === pinnedKeeperId) ?? videos[0];
  if (detailed) {
    for (const channelId of new Set(videos.map((video) => video.channelId))) {
      const lists = await playlistViews(env, channelId, matched);
      for (const video of videos) if (video.channelId === channelId) video.playlists = lists.get(video.id) ?? [];
    }
  }
  return {
    id: row.id, revision, confidence: row.confidence, signals: [...new Set<DuplicateSignal>(matches.flatMap((match) => match.signals))],
    suggestedKeeperId: videos[0].id, pinnedKeeperId,
    keeper: {
      id: keeper.id, title: keeper.title, titleEn: keeper.titleEn, titleAr: keeper.titleAr,
      thumbnailUrl: keeper.thumbnailUrl, durationSeconds: keeper.durationSeconds,
    },
    channels: [...new Set(videos.map((video) => video.channelId))].map((id) => {
      const channel = channelCache.get(id);
      return { id, name: channel?.name ?? '', nameEn: channel?.nameLocalized?.en ?? null, nameAr: channel?.nameLocalized?.ar ?? null };
    }),
    memberCount: videos.length, crossChannel,
    canRemove: videos.some((video) => video.id !== keeper.id && video.canRemove), members: videos, matches,
  };
}

export async function duplicateGroupVideoIds(env: DuplicateJobEnv, groupId: string): Promise<string[]> {
  const rows = await env.SEARCH_DB.prepare(
    'SELECT video_id FROM duplicate_group_members WHERE group_id = ? ORDER BY video_id LIMIT 101',
  ).bind(groupId).all<{ video_id: string }>();
  return rows.results.map(({ video_id }) => video_id);
}

export async function readDuplicateGroup(env: DuplicateJobEnv, actor: DuplicateActor, id: string, detailed = true, omitVideoId?: string) {
  const row = await env.SEARCH_DB.prepare(
    'SELECT id, scope_key, channel_id, confidence, pinned_keeper_id, pinned_revision FROM duplicate_groups WHERE id = ? AND member_count >= 2',
  ).bind(id).first<GroupRow>();
  return row ? materializeGroup(env, actor, row, detailed, omitVideoId) : null;
}

export async function readDuplicateGroups(env: DuplicateJobEnv, actor: DuplicateActor, options: GroupOptions): Promise<{
  items: DuplicateGroupSummary[]; nextCursor: string | null;
} | null> {
  const db = env.SEARCH_DB;
  const cursor = options.cursor?.split(':');
  if (cursor && (cursor.length !== 2 || !['exact', 'likely', 'possible'].includes(cursor[0]))) return null;
  // Different signals can find the same videos. Prefer the first group with
  // that membership in this scope before applying the pagination cursor.
  const where = ['g.member_count >= 2', `
    NOT EXISTS (
      SELECT 1 FROM duplicate_group_members shared
      JOIN duplicate_groups other ON other.id = shared.group_id
      WHERE shared.video_id = (
        SELECT video_id FROM duplicate_group_members WHERE group_id = g.id ORDER BY video_id LIMIT 1
      )
      AND other.scope_key = g.scope_key AND other.confidence = g.confidence
      AND other.member_count = g.member_count AND other.id < g.id
      AND NOT EXISTS (
        SELECT 1 FROM duplicate_group_members member WHERE member.group_id = g.id
        AND NOT EXISTS (
          SELECT 1 FROM duplicate_group_members verified
          WHERE verified.group_id = other.id AND verified.video_id = member.video_id
        )
      )
    )
  `];
  const params: unknown[] = [];
  if (options.crossChannel) {
    if (!actor.staff) return null;
    where.push('g.scope_key = ?');
    params.push(CROSS_CHANNEL_SCOPE);
    if (options.channelId) {
      where.push('EXISTS (SELECT 1 FROM duplicate_group_members WHERE group_id = g.id AND channel_id = ?)');
      params.push(options.channelId);
    }
  } else if (options.channelId) {
    where.push('g.channel_id = ? AND g.scope_key = ?');
    params.push(options.channelId, localGroupScope(options.channelId, actor.staff));
  } else if (actor.staff) {
    where.push("g.channel_id IS NOT NULL AND g.scope_key LIKE 'admin:%'");
  } else {
    where.push("g.scope_key LIKE 'studio:%' AND (EXISTS (SELECT 1 FROM channel_access a WHERE a.channel_id = g.channel_id AND a.user_id = ?) OR EXISTS (SELECT 1 FROM content_ownership o WHERE o.kind = 'channel' AND o.id = g.channel_id AND o.owner_id = ?))");
    params.push(actor.id, actor.id);
  }
  if (options.confidence) {
    where.push('g.confidence = ?');
    params.push(options.confidence);
  }
  if (cursor) {
    where.push('(g.confidence, g.id) > (?, ?)');
    params.push(...cursor);
  }
  const count = Math.min(options.limit, 8);
  const page = await db.prepare(`
    SELECT g.id, g.scope_key, g.channel_id, g.confidence, g.pinned_keeper_id, g.pinned_revision
    FROM duplicate_groups g WHERE ${where.join(' AND ')}
    ORDER BY g.confidence, g.id LIMIT ?
  `).bind(...params, count + 1).all<GroupRow>();
  const items: DuplicateGroupSummary[] = [];
  for (const row of page.results.slice(0, count)) {
    const group = await materializeGroup(env, actor, row, false);
    if (!group) continue;
    const { members: _members, matches: _matches, ...summary } = group;
    items.push(summary);
  }
  const last = page.results[count - 1];
  return { items, nextCursor: page.results.length > count ? last.confidence + ':' + last.id : null };
}

export async function setDuplicateKeeper(
  env: DuplicateJobEnv, group: DuplicateGroup, keeperId: string | null,
): Promise<boolean> {
  if (group.pinnedKeeperId === keeperId) return true;
  const [base, version] = group.revision.split(':');
  const revision = base + ':' + String(Number(version) + 1);
  const result = await env.SEARCH_DB.prepare(`
    UPDATE duplicate_groups SET pinned_keeper_id = ?, pinned_revision = ?
    WHERE id = ? AND (pinned_revision = ? OR (? = '0' AND
      (pinned_revision IS NULL OR substr(pinned_revision, 1, 64) <> ?)))
  `).bind(keeperId, revision, group.id, group.revision, version, base).run();
  return result.meta.changes > 0;
}

export async function dismissDuplicateGroup(env: DuplicateJobEnv, group: DuplicateGroup): Promise<void> {
  await env.SEARCH_DB.prepare(`
    INSERT INTO duplicate_pair_decisions (left_id, right_id, scope_key, dismissed_at)
    SELECT json_extract(pair.value, '$[0]'), json_extract(pair.value, '$[1]'), g.scope_key, ?
    FROM duplicate_groups g, json_each(?) pair
    WHERE g.id = ?
    ON CONFLICT(left_id, right_id, scope_key) DO UPDATE SET dismissed_at = excluded.dismissed_at
  `).bind(new Date().toISOString(), JSON.stringify(group.matches.map(({ leftId, rightId }) => [leftId, rightId])), group.id).run();
}
