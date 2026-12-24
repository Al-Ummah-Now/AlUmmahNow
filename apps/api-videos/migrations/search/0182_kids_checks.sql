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
  wait_reason TEXT,                        -- waiting: queued | running | retry | transcript | budget | off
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
  transcript_job TEXT,                     -- the caption job it waits for, or last waited for; NULL while waiting: in line for one
  transcript_from INTEGER NOT NULL DEFAULT 0, -- when a person last asked for a new check: a transcript that failed before may be tried again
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
CREATE INDEX IF NOT EXISTS idx_kids_checks_transcript ON kids_checks (transcript_job, created_at) WHERE active = 1 AND state = 'waiting' AND wait_reason = 'transcript';

-- Every video that is already for kids starts as waiting; the cron queues them after the deploy (no manual step)
INSERT OR IGNORE INTO kids_checks (video_id, channel_id, category, state, wait_reason, next_at, created_at, updated_at)
  SELECT id, channel_id, category, 'waiting', 'queued', 0, indexed_at, indexed_at FROM search_videos
  WHERE category IN (SELECT value FROM video_categories WHERE kids = 1) OR json_extract(payload, '$.madeForKids') = 1;
UPDATE search_videos SET kids = 1 WHERE id IN (SELECT video_id FROM kids_checks);

-- What is said in a video for kids that we never listened to: a caption job of our own (origin kids_check in
-- shared-types caption-jobs.ts). Its transcript is only for the check. kids_media: which of the video's media was
-- listened to ('' = as uploaded, else the Studio edit's id); NULL = every other caption job.
ALTER TABLE caption_jobs ADD COLUMN kids_media TEXT;
-- How often its audio came from other media than kids_media (a media worker from before the kids check): it is asked for
-- again a few times, then the job fails.
ALTER TABLE caption_jobs ADD COLUMN kids_wrong_media INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_caption_jobs_kids ON caption_jobs (video_id, created_at) WHERE kids_media IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_caption_jobs_kids_active ON caption_jobs (created_at) WHERE kids_media IS NOT NULL AND status NOT IN ('ready', 'failed', 'cancelled');

-- Studio "Needs attention" (0164) leaves those jobs out: the creator never started one and can do nothing about it.
-- The same triggers again, with that one condition (ATTENTION_EXT_SQL in shared-types studio-attention.ts).
DROP TRIGGER IF EXISTS attention_caption_added;
CREATE TRIGGER attention_caption_added AFTER INSERT ON caption_jobs BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id = NEW.video_id; END;
DROP TRIGGER IF EXISTS attention_caption_changed;
CREATE TRIGGER attention_caption_changed AFTER UPDATE OF status ON caption_jobs WHEN OLD.status IS NOT NEW.status BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id = NEW.video_id; END;
DROP TRIGGER IF EXISTS attention_caption_removed;
CREATE TRIGGER attention_caption_removed AFTER DELETE ON caption_jobs BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id = OLD.video_id; END;
DROP TRIGGER IF EXISTS attention_duplicate_member_added;
CREATE TRIGGER attention_duplicate_member_added AFTER INSERT ON duplicate_group_members BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id IN (SELECT video_id FROM duplicate_group_members WHERE group_id = NEW.group_id); END;
DROP TRIGGER IF EXISTS attention_duplicate_member_removed;
CREATE TRIGGER attention_duplicate_member_removed AFTER DELETE ON duplicate_group_members BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND (id = OLD.video_id OR id IN (SELECT video_id FROM duplicate_group_members WHERE group_id = OLD.group_id)); END;
DROP TRIGGER IF EXISTS attention_duplicate_group_changed;
CREATE TRIGGER attention_duplicate_group_changed AFTER UPDATE OF member_count, scope_key ON duplicate_groups WHEN OLD.member_count IS NOT NEW.member_count OR OLD.scope_key IS NOT NEW.scope_key BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id IN (SELECT video_id FROM duplicate_group_members WHERE group_id = NEW.id); END;
DROP TRIGGER IF EXISTS attention_duplicate_decision_added;
CREATE TRIGGER attention_duplicate_decision_added AFTER INSERT ON duplicate_pair_decisions BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id IN (NEW.left_id, NEW.right_id); END;
DROP TRIGGER IF EXISTS attention_duplicate_decision_changed;
CREATE TRIGGER attention_duplicate_decision_changed AFTER UPDATE OF dismissed_at ON duplicate_pair_decisions BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id IN (NEW.left_id, NEW.right_id); END;
DROP TRIGGER IF EXISTS attention_duplicate_decision_removed;
CREATE TRIGGER attention_duplicate_decision_removed AFTER DELETE ON duplicate_pair_decisions BEGIN UPDATE content_ownership SET attention_ext = ( (CASE WHEN EXISTS ( SELECT 1 FROM caption_jobs j WHERE j.video_id = content_ownership.id AND j.status = 'failed' AND j.kids_media IS NULL AND NOT EXISTS (SELECT 1 FROM caption_jobs k WHERE k.video_id = j.video_id AND k.kind = j.kind AND k.kids_media IS NULL AND COALESCE(k.language, '') = COALESCE(j.language, '') AND k.created_at > j.created_at) ) THEN 64 ELSE 0 END) | (CASE WHEN EXISTS ( SELECT 1 FROM duplicate_group_members me JOIN duplicate_groups g ON g.id = me.group_id AND g.member_count >= 2 AND g.scope_key = 'studio:' || content_ownership.channel_id JOIN duplicate_group_members other ON other.group_id = g.id AND other.video_id <> me.video_id WHERE me.video_id = content_ownership.id AND NOT EXISTS (SELECT 1 FROM duplicate_pair_decisions d WHERE d.scope_key = g.scope_key AND d.dismissed_at IS NOT NULL AND ((d.left_id = me.video_id AND d.right_id = other.video_id) OR (d.left_id = other.video_id AND d.right_id = me.video_id))) ) THEN 128 ELSE 0 END) ) WHERE kind = 'video' AND id IN (OLD.left_id, OLD.right_id); END;

-- The jobs dashboard (0160) names them apart from captions: the same triggers, with their own kind.
DROP TRIGGER IF EXISTS job_outbox_caption_added;
CREATE TRIGGER job_outbox_caption_added AFTER INSERT ON caption_jobs
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('caption', NEW.id, 'u', json_object(
    'kind', CASE WHEN NEW.kids_media IS NOT NULL THEN 'transcribe-kids' ELSE NEW.kind END, 'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'error', substr(NEW.error, 1, 200), 'progress_done', NEW.progress_done, 'progress_total', NEW.progress_total, 'cost_usd', NEW.cost_usd,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
DROP TRIGGER IF EXISTS job_outbox_caption_changed;
CREATE TRIGGER job_outbox_caption_changed AFTER UPDATE ON caption_jobs
WHEN OLD.status IS NOT NEW.status OR OLD.attempts IS NOT NEW.attempts
  OR (NEW.progress_total > 0 AND OLD.progress_done * 10 / NEW.progress_total IS NOT NEW.progress_done * 10 / NEW.progress_total)
BEGIN
  INSERT INTO job_outbox (src, id, op, snap, at) VALUES ('caption', NEW.id, 'u', json_object(
    'kind', CASE WHEN NEW.kids_media IS NOT NULL THEN 'transcribe-kids' ELSE NEW.kind END, 'video_id', NEW.video_id, 'channel_id', NEW.channel_id, 'status', NEW.status, 'attempts', NEW.attempts,
    'error', substr(NEW.error, 1, 200), 'progress_done', NEW.progress_done, 'progress_total', NEW.progress_total, 'cost_usd', NEW.cost_usd,
    'created_at', NEW.created_at, 'updated_at', NEW.updated_at, 'finished_at', NEW.finished_at
  ), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;
