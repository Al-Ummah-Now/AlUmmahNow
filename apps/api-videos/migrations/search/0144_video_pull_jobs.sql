-- URL pulls (wiki AUN-AGENTS §6.3): a video made from a link an agent or the CLI gave, copied into
-- the originals bucket by the video-pull queue in steps, then completed like any upload.
-- One row per video. source_url is kept only while the pull runs (cleared when it ends); the host
-- stays for Operations -> Troubleshooting. Rows of an erased account go with it.
CREATE TABLE IF NOT EXISTS video_pull_jobs (
    video_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    client_id TEXT,
    source_url TEXT,
    source_host TEXT NOT NULL,
    upload_key TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    stored INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('queued', 'pulling', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    error_detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_pull_jobs_updated ON video_pull_jobs (updated_at);
CREATE INDEX IF NOT EXISTS idx_video_pull_jobs_status ON video_pull_jobs (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_video_pull_jobs_user ON video_pull_jobs (user_id);
