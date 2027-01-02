-- The check of videos for women and the making of their blurred version (wiki AUN-BLUR-WOMEN; docs/features/blur-women.md §Making the
-- blurred version): where each video stands. The queue and the admin's numbers use the columns that nothing fills yet. The one written state of it: what was found is on the video's record
-- (`womenBlur`). No rows while the switch has never been on. A row goes with its video. Expand-only: one new table.
CREATE TABLE IF NOT EXISTS video_blur (
  video_id TEXT PRIMARY KEY,
  -- The content it is about, as in blur_cases.source: another file begins again
  source TEXT NOT NULL,
  -- waiting: for its check. checking. making: women were found, and the version is being made. done. failed: given up, it plays as
  -- it is. long: too long to be checked by itself
  state TEXT NOT NULL CHECK (state IN ('waiting', 'checking', 'making', 'done', 'failed', 'long')),
  -- The encode it was last compared with (media_jobs.job_id): after another one it is asked whether the content is the same
  encode_job TEXT,
  -- Above 0: before all others, as somebody of the team waits for it
  rank INTEGER NOT NULL DEFAULT 0,
  -- The check or the making that is under way; any other one is an old one
  job_id TEXT,
  -- The folder the version is written to
  rev TEXT,
  -- Where the women are, as the check found them: a file of the private bucket
  places TEXT,
  -- The separate sound tracks it is made with: { of, trackIds }
  audio_json TEXT,
  -- What a person decided about its women, kept through a new check: { show, missed, whole }
  decided_json TEXT,
  -- The length of the video, and the container seconds its checks took, all tries
  seconds INTEGER,
  used_seconds INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  -- Without word until then it is tried again
  next_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_video_blur_due ON video_blur (state, next_at);
CREATE INDEX IF NOT EXISTS idx_video_blur_rank ON video_blur (rank) WHERE rank > 0;
CREATE INDEX IF NOT EXISTS idx_video_blur_checked ON video_blur (checked_at) WHERE checked_at IS NOT NULL;
