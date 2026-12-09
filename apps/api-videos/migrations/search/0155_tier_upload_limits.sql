-- Per-tier upload limits (issue #1429, admin settings audit): the largest file one upload may be (MB),
-- the longest video (minutes) and the files one batch may start. NULL size and length = no limit and
-- 15 files per batch, what every tier had before, so nothing changes until an admin sets a limit on
-- the Tiers page. An unlimited tier ignores them in code (tierUploadLimits). Expand-only.
ALTER TABLE creator_tiers ADD COLUMN max_file_mb INTEGER;
ALTER TABLE creator_tiers ADD COLUMN max_duration_minutes INTEGER;
ALTER TABLE creator_tiers ADD COLUMN max_batch_files INTEGER NOT NULL DEFAULT 15;

-- The originals retention sweep (#2436 review, lib/media/originals.ts ORIGINALS_SWEEP_SQL): a partial index of the
-- originals still kept and not marked, in completed_at order, so a page reads only the rows due and walks on by cursor.
CREATE INDEX IF NOT EXISTS idx_media_originals_sweep ON media_originals (completed_at, video_id) WHERE deleted_at IS NULL AND keep IS NULL;
