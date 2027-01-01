-- The check of videos for women and the making of their blurred version (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §Making the
-- blurred version): where each video stands. The one written state of it: what was found is on the video's record
-- (`womenBlur`). No rows while the switch has never been on. A row goes with its video. Expand-only: one new table.
CREATE TABLE IF NOT EXISTS video_blur (
  video_id TEXT PRIMARY KEY,
  -- The content it is about, as in blur_cases.source: another file begins again
  source TEXT NOT NULL,
  -- waiting: for its check. checking. making: women were found, and the version is being made. done. failed: given up, it plays as
  -- it is. long: too long to be checked by itself
  state TEXT NOT NULL CHECK (state IN ('waiting', 'checking', 'making', 'done', 'failed', 'long')),
  -- The check or the making that is under way; any other one is an old one
  job_id TEXT,
  -- The folder the version is written to
  rev TEXT,
  -- Where the women are, as the check found them: a file of the private bucket
  places TEXT,
  -- The separate sound tracks it is made with: { of, trackIds }
  audio_json TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  -- Without word until then it is tried again
  next_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_blur_due ON video_blur (state, next_at);
