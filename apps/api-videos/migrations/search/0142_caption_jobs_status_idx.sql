-- Index caption_jobs by status and kind so the hourly budget-notice count
-- (processor captions/budget-notice.ts) does not scan the entire table.
-- Expand-only: a new index.
CREATE INDEX IF NOT EXISTS idx_caption_jobs_status ON caption_jobs (status, kind);
