-- What channel analytics need of a video, for every location (issue #864; lib/videoTallies.ts,
-- lib/search/videoTallyStore.ts). Written by the requests that read a record and by the ownership index pass.
CREATE TABLE IF NOT EXISTS analytics_video_tallies (
  video_id TEXT PRIMARY KEY,
  -- R2 `uploaded` time (ms) of the record; current while it is not below content_ownership.source_version
  version INTEGER NOT NULL,
  -- content_ownership.views when the record was read: views are counted without a new version
  index_views INTEGER NOT NULL DEFAULT 0,
  read_at INTEGER NOT NULL,
  -- JSON: title, thumbnail, views and reaction counts, without who reacted; 'null' when there is no record
  video TEXT NOT NULL
);

-- A tally goes with the index row of its video, whoever deletes that (purge, account erasure, rebuild)
CREATE TRIGGER IF NOT EXISTS analytics_video_tallies_deleted AFTER DELETE ON content_ownership WHEN OLD.kind = 'video'
BEGIN
  DELETE FROM analytics_video_tallies WHERE video_id = OLD.id;
END;
