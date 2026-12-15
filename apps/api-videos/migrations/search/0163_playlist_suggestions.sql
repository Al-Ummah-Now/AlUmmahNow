-- Suggested playlists (wiki AUN-PLAYLIST-SUGGEST). Keys per video are written at video write time;
-- the playlist-suggest.scan job backfills them, records playlist memberships and materializes groups.

-- Which revision of each eligible video's keys is stored, with what Studio shows of it
CREATE TABLE playlist_suggest_videos (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  input_revision TEXT NOT NULL,
  preview_json TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX idx_playlist_suggest_videos_channel ON playlist_suggest_videos (channel_id, indexed_at);

-- s:<series pattern> (with its number), t:<title segment>, g:<tag>
CREATE TABLE playlist_suggest_keys (
  channel_id TEXT NOT NULL,
  key TEXT NOT NULL,
  video_id TEXT NOT NULL,
  num INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, key, video_id)
) WITHOUT ROWID;
CREATE INDEX idx_playlist_suggest_keys_video ON playlist_suggest_keys (video_id);

-- Which channel playlist each video is in, refreshed by every scan (D8)
CREATE TABLE playlist_suggest_memberships (
  channel_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  playlist_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (channel_id, video_id, playlist_id)
) WITHOUT ROWID;

-- The current suggestions of each channel
CREATE TABLE playlist_suggest_groups (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  group_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('series', 'topic')),
  revision TEXT NOT NULL,
  title TEXT NOT NULL,
  title_en TEXT,
  title_ar TEXT,
  member_ids TEXT NOT NULL,
  numbers TEXT NOT NULL DEFAULT '[]',
  member_count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (channel_id, group_key)
) WITHOUT ROWID;
CREATE INDEX idx_playlist_suggest_groups_channel ON playlist_suggest_groups (channel_id, member_count DESC, id);

-- Not now / created, per channel and group key; kept across rescans (D10, D11)
CREATE TABLE playlist_suggest_decisions (
  channel_id TEXT NOT NULL,
  group_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('dismissed', 'created')),
  playlist_id TEXT,
  actor_id TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, group_key)
) WITHOUT ROWID;

CREATE TABLE playlist_suggest_state (
  channel_id TEXT PRIMARY KEY,
  last_scanned_at TEXT NOT NULL
) WITHOUT ROWID;
