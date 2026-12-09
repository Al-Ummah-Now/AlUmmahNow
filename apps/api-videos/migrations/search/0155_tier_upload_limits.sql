-- Per-tier upload limits (issue #1429, admin settings audit): the largest file one upload may be (MB),
-- the longest video (minutes) and the files one batch may start. NULL size and length = no limit and
-- 15 files per batch, what every tier had before, so nothing changes until an admin sets a limit on
-- the Tiers page. An unlimited tier ignores them in code (tierUploadLimits). Expand-only.
ALTER TABLE creator_tiers ADD COLUMN max_file_mb INTEGER;
ALTER TABLE creator_tiers ADD COLUMN max_duration_minutes INTEGER;
ALTER TABLE creator_tiers ADD COLUMN max_batch_files INTEGER NOT NULL DEFAULT 15;
