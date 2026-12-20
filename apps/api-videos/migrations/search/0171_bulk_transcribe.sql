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
