-- The admin's list of the upload reaper's results (docs/media-delivery/SLOW-UPLOADS.md, lib/uploads/stale-list.ts), so that
-- opening it reads one page and not every result. The result itself is the object ops/upload-reaper/items/<video_id>.json;
-- a row is written with it, compared with it every hour, and goes with it when the video or its owner's account is deleted.
CREATE TABLE IF NOT EXISTS upload_reaper_items (
  video_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- The object's version this row was compared with; NULL since the last write, until the hourly comparison
  etag TEXT,
  -- The result as JSON (ReaperItem)
  item TEXT NOT NULL
) WITHOUT ROWID;
-- One status, newest first, and the number of each status
CREATE INDEX IF NOT EXISTS idx_upload_reaper_items_status ON upload_reaper_items (status, updated_at, video_id);
-- Every result, newest first
CREATE INDEX IF NOT EXISTS idx_upload_reaper_items_updated ON upload_reaper_items (updated_at, video_id);
-- What still needs a decision, newest first
CREATE INDEX IF NOT EXISTS idx_upload_reaper_items_open ON upload_reaper_items (updated_at, video_id) WHERE status NOT IN ('deleted', 'skipped');
