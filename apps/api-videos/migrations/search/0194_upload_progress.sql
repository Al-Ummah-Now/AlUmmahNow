-- How far each upload came (docs/media-delivery/SLOW-UPLOADS.md, lib/uploads/progress.ts). One row per video, until
-- 14 days after its upload finished; it goes at once when the upload is cancelled or removed, or its video is deleted. No file name, no address, no account: the video's record says whose it is.
CREATE TABLE IF NOT EXISTS upload_progress (
  video_id TEXT PRIMARY KEY,
  -- The upload the numbers are of; another upload of the same video starts them again
  upload_key TEXT NOT NULL,
  target TEXT NOT NULL CHECK (target IN ('r2', 'bunny')),
  file_size INTEGER NOT NULL,
  -- Bytes stored from the start without a gap
  stored INTEGER NOT NULL,
  -- Bytes whose time on the line is known, and that time: the average speed
  timed_bytes INTEGER NOT NULL,
  timed_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  -- NULL until the first piece is here
  last_byte_at TEXT,
  -- Bytes a second over the last pieces
  speed INTEGER,
  -- Times it was interrupted and came back, or our storage did not take a piece
  breaks INTEGER NOT NULL DEFAULT 0,
  last_break_at TEXT,
  -- Why it does not go on; NULL again with its next piece
  stopped TEXT CHECK (stopped IN ('interrupted', 'storage', 'refused')),
  app TEXT,
  app_version TEXT,
  -- Every byte is stored
  ended_at TEXT,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
-- The admin's list, newest first, and the clean-up of rows nobody closed
CREATE INDEX IF NOT EXISTS idx_upload_progress_updated ON upload_progress (updated_at, video_id);
