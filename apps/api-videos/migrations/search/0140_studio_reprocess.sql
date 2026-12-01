CREATE TABLE studio_reprocess_attempts (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  video_id TEXT,
  actor_id TEXT,
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL
);
CREATE INDEX idx_studio_reprocess_channel ON studio_reprocess_attempts (channel_id, attempted_at)
  WHERE outcome IN ('reserved', 'queued');
CREATE INDEX idx_studio_reprocess_video ON studio_reprocess_attempts (video_id, attempted_at)
  WHERE outcome IN ('reserved', 'queued');
CREATE INDEX idx_studio_reprocess_actor ON studio_reprocess_attempts (actor_id);
CREATE INDEX idx_studio_reprocess_video_history ON studio_reprocess_attempts (video_id);
CREATE INDEX idx_studio_failed_channel_video ON content_ownership (channel_id, id)
  WHERE kind = 'video' AND is_deleted = 0 AND studio_status = 'failed';

-- Existing admin retries already have a job, but their previous Studio projection said Failed.
-- Future video writes project the active job from the R2 record.
UPDATE content_ownership SET studio_status = 'processing'
WHERE kind = 'video' AND is_deleted = 0 AND studio_status = 'failed' AND upload_status = 'failed'
  AND id IN (SELECT video_id FROM media_jobs WHERE status IN ('queued', 'transcoding'));
