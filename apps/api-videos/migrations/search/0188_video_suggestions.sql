-- Suggestions from a video's own text (docs/features/25-tag-suggestions.md; wiki TOOLS-ADMIN TA-18).
-- Values are checked in code (packages/shared-types/src/video-suggestions.ts), not with CHECK
-- constraints, so a new field or state never needs a table rebuild. Never Quran text.

-- The stored format Studio, the admin and the importer share: one row per video, field and source.
CREATE TABLE IF NOT EXISTS video_suggestions (
  video_id TEXT NOT NULL,
  field TEXT NOT NULL,                   -- 'tags' (later 'title.en', 'description.ar', 'speaker', …)
  source TEXT NOT NULL,                  -- 'vocabulary' | 'ai' | 'local'
  value TEXT NOT NULL,                   -- tags: JSON [{tag, language, source}], best first
  score REAL,
  state TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'edited' | 'rejected'
  decided_by TEXT,                       -- user id
  decided_at INTEGER,
  created_at INTEGER NOT NULL,           -- epoch ms
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, field, source)
);
CREATE INDEX IF NOT EXISTS idx_video_suggestions_decided_by ON video_suggestions (decided_by) WHERE decided_by IS NOT NULL;

-- The queued AI step (video.suggest), one row per text: the same text is asked about once. Its answer
-- is the cache; the text itself is only in the queue message.
CREATE TABLE IF NOT EXISTS video_suggestion_jobs (
  id TEXT PRIMARY KEY,                   -- SHA-256 of the prompt version, the channel and the text
  field TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  video_id TEXT,                         -- NULL for a form whose video does not exist yet
  user_id TEXT NOT NULL,                 -- who asked first
  status TEXT NOT NULL,                  -- 'pending' | 'done' | 'failed' | 'budget' | 'off'
  result_json TEXT,
  model TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_suggestion_jobs_updated ON video_suggestion_jobs (updated_at);
CREATE INDEX IF NOT EXISTS idx_video_suggestion_jobs_user ON video_suggestion_jobs (user_id);
CREATE INDEX IF NOT EXISTS idx_video_suggestion_jobs_video ON video_suggestion_jobs (video_id) WHERE video_id IS NOT NULL;
