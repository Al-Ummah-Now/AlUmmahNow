import type { z } from 'zod';
import {
  type DuplicateCollectionType, type DuplicatePlaylistGroup, type duplicatePlaylistRemoveSchema,
} from '@al-ummah/shared-types';
import { hex, sha256 } from '../attestation/encoding';
import { canManagePlaylist, loadChannelRecord, type ChannelAccessEnv } from '../channelAccess';
import { isSystemPlaylist, newWatchLater, watchLaterId, type WatchLaterPlaylist } from '../library';
import { loadVideoRecord, videoReadAccess } from '../videoReadAccess';
import type { EvidenceVideo } from './index-evidence';

export interface DuplicateCollectionEnv extends ChannelAccessEnv {
  playlists: R2Bucket;
  videos: R2Bucket;
}

export interface CollectionRecord {
  id: string;
  etag: string | null;
  revision: string;
  playlist: WatchLaterPlaylist;
  appliedJobId?: string;
}

export type RemoveCollectionEntries = z.infer<typeof duplicatePlaylistRemoveSchema>;

export async function readDuplicateCollection(
  env: DuplicateCollectionEnv,
  type: DuplicateCollectionType,
  collectionId: string,
  actorId: string,
): Promise<CollectionRecord | null> {
  if (type === 'watch_later' && collectionId !== 'me') return null;
  const id = type === 'watch_later' ? watchLaterId(actorId) : collectionId;
  const object = await env.playlists.get(id);
  const playlist = object ? await object.json<WatchLaterPlaylist>()
    : type === 'watch_later' ? newWatchLater(actorId) : null;
  if (!playlist || playlist.isDeleted || playlist.isHidden) return null;
  if (type === 'watch_later') {
    if (!isSystemPlaylist(playlist) || playlist.userId !== actorId) return null;
  } else if (isSystemPlaylist(playlist)) {
    return null;
  } else if (type === 'personal') {
    if (playlist.channelId || playlist.userId !== actorId) return null;
  } else {
    if (!playlist.channelId || !(await canManagePlaylist(env, playlist, actorId))) return null;
    const channel = await loadChannelRecord(env, playlist.channelId);
    if (!channel || channel.isDeleted || channel.isSuspended || (channel as { isHidden?: boolean }).isHidden) return null;
  }
  const etag = object?.etag ?? null;
  const revision = hex(await sha256(JSON.stringify([type, id, etag])));
  return { id, etag, revision, playlist, appliedJobId: object?.customMetadata?.duplicateCleanupJob };
}

function repeatedPositions(videos: readonly string[]): Map<string, number[]> {
  const positions = new Map<string, number[]>();
  for (const [index, id] of videos.entries()) {
    const existing = positions.get(id);
    if (existing) existing.push(index);
    else positions.set(id, [index]);
  }
  for (const [id, group] of positions) if (group.length < 2) positions.delete(id);
  return positions;
}

async function entryId(revision: string, videoId: string, index: number): Promise<string> {
  return hex(await sha256(JSON.stringify([revision, videoId, index])));
}

export async function duplicateCollectionPage(
  env: DuplicateCollectionEnv,
  record: CollectionRecord,
  actorId: string,
  limit: number,
  cursor?: string,
): Promise<{ items: DuplicatePlaylistGroup[]; nextCursor: string | null } | null> {
  const groups = [...repeatedPositions(record.playlist.videos ?? [])];
  const offset = cursor ? groups.findIndex(([videoId]) => videoId === cursor) + 1 : 0;
  if (cursor && offset === 0) return null;
  const page = groups.slice(offset, offset + limit);
  const items: DuplicatePlaylistGroup[] = [];
  // Limit parallel bucket reads to fit Worker subrequest limits.
  for (const [videoId, positions] of page) {
    const video = await loadVideoRecord<EvidenceVideo>(env, videoId);
    const visible = video ? !!(await videoReadAccess(env, video, actorId)) : false;
    const entries = await Promise.all(positions.map(async (index) => ({
      id: await entryId(record.revision, videoId, index),
      position: index + 1,
      addedAt: null,
    })));
    items.push({
      videoId,
      available: visible,
      video: visible && video ? {
        id: video.id, title: video.title, titleEn: video.titleLocalized?.en ?? null,
        titleAr: video.titleLocalized?.ar ?? null, thumbnailUrl: video.thumbnailUrl || null,
        durationSeconds: video.duration ?? null,
      } : null,
      suggestedKeeperEntryId: entries[0].id,
      entries,
    });
  }
  return {
    items,
    nextCursor: offset + limit < groups.length ? page[page.length - 1][0] : null,
  };
}

export async function prepareCollectionRemoval(
  record: CollectionRecord,
  selection: RemoveCollectionEntries,
): Promise<number[] | null> {
  const groups = repeatedPositions(record.playlist.videos ?? []);
  const touched = new Set<string>();
  const remove = new Set<number>();
  for (const group of selection.groups) {
    if (touched.has(group.videoId)) return null;
    touched.add(group.videoId);
    const positions = groups.get(group.videoId);
    if (!positions) return null;
    const ids = await Promise.all(positions.map((position) => entryId(record.revision, group.videoId, position)));
    const keeper = ids.indexOf(group.keeperEntryId);
    if (keeper === -1) return null;
    for (const id of group.removeEntryIds) {
      const index = ids.indexOf(id);
      if (index === -1 || index === keeper || remove.has(positions[index])) return null;
      remove.add(positions[index]);
    }
  }
  return [...remove].sort((a, b) => a - b);
}

/** Compare-and-set protects regular playlist changes that race a queued duplicate cleanup. */
export async function applyCollectionRemoval(
  env: DuplicateCollectionEnv,
  collection: CollectionRecord,
  jobId: string,
  remove: readonly number[],
): Promise<boolean> {
  if (collection.appliedJobId === jobId) return true;
  if (!collection.etag) return false;
  const positions = new Set(remove);
  const playlist = {
    ...collection.playlist,
    videos: collection.playlist.videos.filter((_id, index) => !positions.has(index)),
    dateModified: new Date().toISOString(),
  };
  return !!(await env.playlists.put(collection.id, JSON.stringify(playlist), {
    onlyIf: { etagMatches: collection.etag },
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { duplicateCleanupJob: jobId },
  }));
}
