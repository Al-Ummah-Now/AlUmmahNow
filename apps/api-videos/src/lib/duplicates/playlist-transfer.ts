import { playlistSortOf } from '@al-ummah/shared-types';
import { isSystemPlaylist, type WatchLaterPlaylist } from '../library';
import { loadPlaylistVideos, markOrderRefreshed, orderOf } from '../playlistOrder';
import R2Repository from '../r2Repo';

interface TransferEnv {
  SEARCH_DB: D1Database;
  playlists: R2Bucket;
  videos: R2Bucket;
}

interface PlaylistState {
  videos: string[];
  videoAddedAt: Record<string, string> | null;
  coverVideoId: string | null;
}

function fields(playlist: WatchLaterPlaylist): PlaylistState {
  return {
    videos: playlist.videos ?? [],
    videoAddedAt: playlist.videoAddedAt ?? null,
    coverVideoId: playlist.coverVideoId ?? null,
  };
}

function equalState(playlist: WatchLaterPlaylist, state: PlaylistState) {
  const current = fields(playlist);
  return current.coverVideoId === state.coverVideoId &&
    JSON.stringify(current.videos) === JSON.stringify(state.videos) &&
    JSON.stringify(current.videoAddedAt) === JSON.stringify(state.videoAddedAt);
}

function writeFields(playlist: WatchLaterPlaylist, state: PlaylistState) {
  playlist.videos = state.videos;
  if (state.videoAddedAt) playlist.videoAddedAt = state.videoAddedAt;
  else delete playlist.videoAddedAt;
  if (state.coverVideoId) playlist.coverVideoId = state.coverVideoId;
  else delete playlist.coverVideoId;
  playlist.dateModified = new Date().toISOString();
  if (playlistSortOf(playlist).sortMode === 'auto') markOrderRefreshed(playlist, playlist.dateModified);
}

interface JournalRow { before_json: string; after_json: string }

export async function transferDuplicatePlaylist(
  env: TransferEnv, playlistId: string, channelId: string, videoId: string, keeperId: string,
): Promise<void> {
  const db = env.SEARCH_DB;
  const repo = new R2Repository<WatchLaterPlaylist>(env.playlists);
  const playlist = await repo.getObject(playlistId);
  if (!playlist || playlist.channelId !== channelId || playlist.isDeleted || playlist.isHidden || isSystemPlaylist(playlist)) return;
  const existing = await db.prepare(
    'SELECT before_json, after_json FROM duplicate_playlist_journal WHERE video_id = ? AND playlist_id = ?',
  ).bind(videoId, playlistId).first<JournalRow>();
  let before: PlaylistState;
  let after: PlaylistState;
  if (existing) {
    before = JSON.parse(existing.before_json) as PlaylistState;
    after = JSON.parse(existing.after_json) as PlaylistState;
  } else {
    before = fields(playlist);
    if (!before.videos.includes(videoId) && before.coverVideoId !== videoId) return;
    const replaceIndex = before.videos.includes(keeperId) ? -1 : before.videos.indexOf(videoId);
    after = {
      videos: before.videos.flatMap((id, index) => index === replaceIndex ? [keeperId] : id === videoId ? [] : [id]),
      coverVideoId: before.coverVideoId === videoId ? keeperId : before.coverVideoId,
      videoAddedAt: before.videoAddedAt ? { ...before.videoAddedAt } : null,
    };
    if (after.videoAddedAt?.[videoId]) {
      after.videoAddedAt[keeperId] ??= after.videoAddedAt[videoId];
      delete after.videoAddedAt[videoId];
    }
    const sort = playlistSortOf(playlist);
    if (sort.sortMode === 'auto') {
      const map = await loadPlaylistVideos(env, after.videos);
      after.videos = orderOf({ ...after, videoAddedAt: after.videoAddedAt ?? undefined }, map, sort);
    }
    await db.prepare(`
      INSERT INTO duplicate_playlist_journal(video_id, playlist_id, before_json, after_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(video_id, playlist_id) DO NOTHING
    `).bind(videoId, playlistId, JSON.stringify(before), JSON.stringify(after)).run();
  }
  await repo.updateObject(playlistId, (fresh) => {
    if (fresh.channelId !== channelId || fresh.isDeleted || fresh.isHidden || !equalState(fresh, before)) return false;
    writeFields(fresh, after);
    return true;
  });
}

export async function reverseDuplicatePlaylistTransfers(env: TransferEnv, videoId: string, channelId: string): Promise<void> {
  const db = env.SEARCH_DB;
  const repo = new R2Repository<WatchLaterPlaylist>(env.playlists);
  let cursor = '';
  for (;;) {
    const { results } = await db.prepare(`
      SELECT playlist_id, before_json, after_json FROM duplicate_playlist_journal
      WHERE video_id = ? AND playlist_id > ? ORDER BY playlist_id LIMIT 25
    `).bind(videoId, cursor).all<JournalRow & { playlist_id: string }>();
    for (const row of results) {
      const before = JSON.parse(row.before_json) as PlaylistState;
      const after = JSON.parse(row.after_json) as PlaylistState;
      await repo.updateObject(row.playlist_id, (fresh) => {
        if (fresh.channelId !== channelId || fresh.isDeleted || fresh.isHidden || !equalState(fresh, after)) return false;
        writeFields(fresh, before);
        return true;
      });
      cursor = row.playlist_id;
    }
    if (results.length < 25) return;
  }
}
