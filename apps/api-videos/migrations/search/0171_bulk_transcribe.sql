-- "Transcribe videos without captions" (shared-types bulk-transcribe.ts). Expand-only.
--
-- detect_language: the job's language is a first guess and Whisper names the real one on the first chunk.
-- Until now only the automatic captions did this, told apart by who requested them.
ALTER TABLE caption_jobs ADD COLUMN detect_language INTEGER NOT NULL DEFAULT 0;

-- One active run per channel: two members (or an admin and a member) pressing Start at once get the same
-- run (lib/admin/jobs.ts createExclusiveJob), as 0156 does for the index rebuilds. The kind is new, so no
-- row can be active twice yet.
CREATE UNIQUE INDEX IF NOT EXISTS ux_admin_jobs_one_active_transcribe
  ON admin_jobs (target_id)
  WHERE status IN ('queued', 'running', 'retrying') AND kind = 'video.transcribe-missing';


-- The videos of a run: the job goes through the channel page by page and adds what it finds, then
-- settles them one by one. Purged with its admin_jobs row (processor erasure/admin-history.ts).
CREATE TABLE IF NOT EXISTS bulk_transcribe_videos (
  job_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  -- The video's creation time: a run takes the newest first, as its preview does
  video_created_at INTEGER NOT NULL DEFAULT 0,
  -- NULL until its turn; then what the run decided (shared-types BulkTranscribeOutcome)
  status TEXT,
  -- started: the video's own caption job
  caption_job_id TEXT,
  -- Times its job could not be started
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, video_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bulk_transcribe_videos_turn
  ON bulk_transcribe_videos (job_id, status, video_created_at DESC, video_id);
