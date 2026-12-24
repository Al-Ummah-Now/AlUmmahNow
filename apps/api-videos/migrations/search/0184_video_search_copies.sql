-- What GET /api/videos/search ranks videos by, so a search reads from R2 only the page it returns
-- (issue #864; lib/search/videoSearchCopies.ts). Filled by the searches themselves; an absent row costs one R2 read.
CREATE TABLE IF NOT EXISTS video_search_copies (
  video_id TEXT PRIMARY KEY,
  -- R2 `uploaded` time (ms) of the record copied; current while it is not below content_ownership.source_version
  version INTEGER NOT NULL,
  -- content_ownership.views when the record was read: views are counted without a new version
  index_views INTEGER NOT NULL DEFAULT 0,
  -- JSON of the fields the search filters, scores and sorts by
  record TEXT NOT NULL
);

-- A copy goes with the index row of its video, whoever deletes that (purge, account erasure, rebuild)
CREATE TRIGGER IF NOT EXISTS video_search_copies_video_deleted AFTER DELETE ON content_ownership WHEN OLD.kind = 'video'
BEGIN
  DELETE FROM video_search_copies WHERE video_id = OLD.id;
END;
