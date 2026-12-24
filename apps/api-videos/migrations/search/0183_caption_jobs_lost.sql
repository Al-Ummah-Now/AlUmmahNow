-- Caption jobs whose queue message or worker was lost (issue #2737; lib/captions/lost.ts).

-- How often the job was sent again because it had gone silent: once at most, then it ends. An admin's Retry starts at 0.
ALTER TABLE caption_jobs ADD COLUMN lost_resends INTEGER NOT NULL DEFAULT 0;

-- The sweep's read, once a minute: the jobs at work that said nothing for the longest. Ended jobs are not in it.
CREATE INDEX IF NOT EXISTS idx_caption_jobs_lost ON caption_jobs (status, updated_at) WHERE status NOT IN ('ready', 'failed', 'cancelled');
