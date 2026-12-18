-- Review count at successful translation completion. Existing jobs default to zero.
ALTER TABLE caption_jobs ADD COLUMN lines_needing_review INTEGER NOT NULL DEFAULT 0 CHECK (lines_needing_review >= 0);
