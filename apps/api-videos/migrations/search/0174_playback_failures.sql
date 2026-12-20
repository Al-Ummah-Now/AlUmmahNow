-- Playback failure captures (owner 2026-12-20): the failed manifest request and the CDN's answer, per
-- video, with who saw it (viewer, bot or unknown). Kept 30 days, at most 20 rows per video
-- (lib/media/playback-failures.ts). No IP, cookie, Authorization header or signature is ever stored.
CREATE TABLE IF NOT EXISTS playback_failures (
	id TEXT PRIMARY KEY,
	video_id TEXT NOT NULL,
	received_at INTEGER NOT NULL,
	provider TEXT NOT NULL,
	reason TEXT NOT NULL,
	status INTEGER,
	client TEXT NOT NULL,
	surface TEXT NOT NULL,
	app TEXT,
	app_version TEXT,
	capture TEXT
);
CREATE INDEX IF NOT EXISTS idx_playback_failures_video ON playback_failures (video_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_playback_failures_received ON playback_failures (received_at);
-- Counts per video, UTC day, who and status (status 0 = none the player could read): the 30-day split
-- and the admin list stay exact while the rows above are capped at 20 a video.
CREATE TABLE IF NOT EXISTS playback_failure_daily (
	video_id TEXT NOT NULL,
	day TEXT NOT NULL,
	client TEXT NOT NULL,
	status INTEGER NOT NULL,
	n INTEGER NOT NULL DEFAULT 0,
	last_at INTEGER NOT NULL,
	PRIMARY KEY (video_id, day, client, status)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_playback_failure_daily_day ON playback_failure_daily (day);
