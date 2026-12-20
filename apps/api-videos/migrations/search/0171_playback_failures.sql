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
