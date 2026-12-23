-- Kids categories and the kids check (owner 2026-12-23: "kids categories has kids flag, and that anything tag kids is
-- checked so that its proper for kids"). Owned by api-videos; admin-api switches the flag and records people's
-- decisions, the processor runs the check (packages/shared-types kids-check.ts and search/kids-checks.ts).
ALTER TABLE video_categories ADD COLUMN kids INTEGER NOT NULL DEFAULT 0;
UPDATE video_categories SET kids = 1 WHERE value = 'islamic_kids';

-- 0 = not for kids, 1 = for kids and not found suitable (yet), 2 = for kids and found suitable.
-- A kids category lists only its 2s, so a row this column was never set on stays out of it.
ALTER TABLE search_videos ADD COLUMN kids INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_search_videos_kids ON search_videos (category, created_at) WHERE kids = 2;
-- A public video a Worker from before this migration indexed during the deploy: for kids, but its column says 0. The
-- cron looks for them every minute (missedKidsVideos), by category and by the creator's mark.
CREATE INDEX IF NOT EXISTS idx_search_videos_kids_missed ON search_videos (category) WHERE kids = 0 AND visible = 1;
CREATE INDEX IF NOT EXISTS idx_search_videos_kids_missed_mark ON search_videos (id) WHERE kids = 0 AND visible = 1 AND json_extract(payload, '$.madeForKids') = 1;

-- One row per video that is, or was, for kids. A row whose video stops being for kids is kept (active = 0), so a
-- person's decision still stands if it comes back unchanged. No creator can write here.
CREATE TABLE IF NOT EXISTS kids_checks (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT,
  category TEXT,
  active INTEGER NOT NULL DEFAULT 1,       -- the video is public and for kids now
  state TEXT NOT NULL DEFAULT 'waiting',   -- waiting | suitable | not_suitable | needs_person | failed
  wait_reason TEXT,                        -- waiting: queued | running | retry | budget | off
  needs_decision INTEGER NOT NULL DEFAULT 0,
  safety_hold INTEGER NOT NULL DEFAULT 0,  -- sent to child safety reports; outlives edits and new checks, only a senior reviewer lifts it
  person_refused INTEGER NOT NULL DEFAULT 0, -- a person said not suitable; after an edit only a person can say suitable
  content_key TEXT NOT NULL DEFAULT '',    -- the exact content the state is about ('' = not read yet)
  source_version INTEGER NOT NULL DEFAULT 0, -- when that content was stored (R2 uploaded, ms)
  run_id TEXT,                             -- the attempt allowed to write a result
  reasons_json TEXT,                       -- KidsReason[]: fixed codes with a quote or a time
  checked_json TEXT,                       -- what was read: text, picture, transcript, frames
  model TEXT,
  decided_by TEXT,                         -- ai | person
  decided_user TEXT,
  decided_at INTEGER,
  asked_at INTEGER,                        -- the creator asked for another look at this content
  attempts INTEGER NOT NULL DEFAULT 0,
  log_json TEXT,                           -- the current attempt only
  last_error TEXT,
  next_at INTEGER,                         -- when to (re)send it to the queue; NULL = nothing to send
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kids_checks_decide ON kids_checks (updated_at) WHERE active = 1 AND needs_decision = 1;
CREATE INDEX IF NOT EXISTS idx_kids_checks_state ON kids_checks (state, updated_at) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_kids_checks_active ON kids_checks (updated_at) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_kids_checks_due ON kids_checks (next_at) WHERE next_at IS NOT NULL;

-- Every video that is already for kids starts as waiting; the cron queues them after the deploy (no manual step)
INSERT OR IGNORE INTO kids_checks (video_id, channel_id, category, state, wait_reason, next_at, created_at, updated_at)
  SELECT id, channel_id, category, 'waiting', 'queued', 0, indexed_at, indexed_at FROM search_videos
  WHERE category IN (SELECT value FROM video_categories WHERE kids = 1) OR json_extract(payload, '$.madeForKids') = 1;
UPDATE search_videos SET kids = 1 WHERE id IN (SELECT video_id FROM kids_checks);
