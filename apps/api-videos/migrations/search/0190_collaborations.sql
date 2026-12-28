-- Channel collaborations on a video (AUN-958, docs/features/collaborations.md): other channels credited
-- on one video, or on the recording of an ended live stream. One row per invitation; this table is the
-- only place a credit is kept (the video's own record never names one).
--
-- item_* and owner_channel_id are copies the triggers below keep, for list order and visibility. They
-- have no constraint on purpose: the triggers run inside every write of a video or a view count, and
-- must never be able to fail one. Everything else is checked by the statements that write it
-- (packages/shared-types/src/search/collaborations.ts).
CREATE TABLE IF NOT EXISTS collaborations (
  id TEXT NOT NULL PRIMARY KEY,
  item_kind TEXT NOT NULL,               -- 'video' | 'stream'
  item_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,              -- the credited channel
  state TEXT NOT NULL,                   -- 'waiting' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'removed' | 'withdrawn'
  position INTEGER NOT NULL DEFAULT 0,   -- the owner's order
  analytics INTEGER NOT NULL DEFAULT 0,  -- may see this video's analytics
  invited_by TEXT NOT NULL,
  invited_at INTEGER NOT NULL,           -- epoch ms, like every time here
  expires_at INTEGER NOT NULL,
  answered_by TEXT,
  answered_at INTEGER,
  ended_by TEXT,                         -- NULL: ended by itself (moved, expired)
  ended_at INTEGER,
  end_reason TEXT,
  owner_channel_id TEXT,
  item_at INTEGER,
  item_views INTEGER,
  item_short INTEGER,
  item_listed INTEGER                    -- 1: everyone can find the item
);

-- One open row per item and channel, however many invitations arrive at once
CREATE UNIQUE INDEX IF NOT EXISTS idx_collaborations_open ON collaborations (item_kind, item_id, channel_id) WHERE state IN ('waiting', 'accepted');
CREATE INDEX IF NOT EXISTS idx_collaborations_item ON collaborations (item_kind, item_id, state, position, channel_id);
-- What a channel is credited on, in list order
CREATE INDEX IF NOT EXISTS idx_collaborations_channel_at ON collaborations (channel_id, item_kind, item_short, item_at, item_id, owner_channel_id, answered_at) WHERE state = 'accepted' AND item_listed = 1;
CREATE INDEX IF NOT EXISTS idx_collaborations_channel_views ON collaborations (channel_id, item_kind, item_short, item_views, item_id) WHERE state = 'accepted' AND item_listed = 1;
-- What is new to a channel's subscribers: credits accepted before the video came out (the dot in the side menu)
CREATE INDEX IF NOT EXISTS idx_collaborations_news ON collaborations (channel_id, item_at) WHERE item_kind = 'video' AND state = 'accepted' AND item_listed = 1 AND answered_at <= item_at;
-- Studio and admin pages, and the invitations a channel sent today
CREATE INDEX IF NOT EXISTS idx_collaborations_channel_state ON collaborations (channel_id, state, invited_at, id);
CREATE INDEX IF NOT EXISTS idx_collaborations_owner ON collaborations (owner_channel_id, invited_at, id);
CREATE INDEX IF NOT EXISTS idx_collaborations_inviter ON collaborations (invited_by, invited_at);
CREATE INDEX IF NOT EXISTS idx_collaborations_expiry ON collaborations (expires_at) WHERE state = 'waiting';

-- What happened to a collaboration, by whom: the history, and the notices still to send (notified_at NULL)
CREATE TABLE IF NOT EXISTS collaboration_events (
  id TEXT NOT NULL PRIMARY KEY,
  collaboration_id TEXT NOT NULL,
  event TEXT NOT NULL,                   -- a state, or 'file_replaced' | 'audience_changed' | 'taken_down'
  actor_id TEXT,
  reason TEXT,
  at INTEGER NOT NULL,
  notified_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_collaboration_events_row ON collaboration_events (collaboration_id, at);
CREATE INDEX IF NOT EXISTS idx_collaboration_events_actor ON collaboration_events (actor_id, at);
CREATE INDEX IF NOT EXISTS idx_collaboration_events_unsent ON collaboration_events (at) WHERE notified_at IS NULL;

-- Channels a channel takes no invitations from
CREATE TABLE IF NOT EXISTS collaboration_refusals (
  channel_id TEXT NOT NULL,
  refused_channel_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, refused_channel_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_collaboration_refusals_person ON collaboration_refusals (created_by);

-- Every state a row reaches is an event, in the same write
CREATE TRIGGER IF NOT EXISTS collaborations_added AFTER INSERT ON collaborations
BEGIN
  INSERT INTO collaboration_events (id, collaboration_id, event, actor_id, at)
  VALUES (lower(hex(randomblob(16))), NEW.id, NEW.state, NEW.invited_by, COALESCE(NEW.invited_at, 0));
END;
CREATE TRIGGER IF NOT EXISTS collaborations_moved_on AFTER UPDATE OF state ON collaborations
WHEN OLD.state IS NOT NEW.state
BEGIN
  INSERT INTO collaboration_events (id, collaboration_id, event, actor_id, reason, at)
  VALUES (lower(hex(randomblob(16))), NEW.id, NEW.state,
    CASE WHEN NEW.state IN ('accepted', 'declined') THEN NEW.answered_by ELSE NEW.ended_by END,
    NEW.end_reason,
    COALESCE(CASE WHEN NEW.state IN ('accepted', 'declined') THEN NEW.answered_at ELSE NEW.ended_at END, 0));
END;

-- The copies follow the video's index row. A row with no collaboration costs one index seek.
CREATE TRIGGER IF NOT EXISTS collaborations_video_added AFTER INSERT ON content_ownership
WHEN NEW.kind = 'video'
BEGIN
  UPDATE collaborations SET item_at = COALESCE(NEW.created_at, 0), item_views = NEW.views, item_short = NEW.is_short,
    item_listed = (NEW.is_public = 1 AND NEW.is_hidden = 0 AND NEW.is_deleted = 0 AND (NEW.upload_status IS NULL OR NEW.upload_status = 'ready')
      AND (NEW.schedule_status IS NULL OR NEW.schedule_status NOT IN ('scheduled', 'publishing')))
  WHERE item_kind = 'video' AND item_id = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS collaborations_video_changed
AFTER UPDATE OF created_at, views, is_short, is_public, is_hidden, is_deleted, upload_status, schedule_status ON content_ownership
WHEN NEW.kind = 'video' AND (OLD.created_at IS NOT NEW.created_at OR OLD.views IS NOT NEW.views OR OLD.is_short IS NOT NEW.is_short
  OR OLD.is_public IS NOT NEW.is_public OR OLD.is_hidden IS NOT NEW.is_hidden OR OLD.is_deleted IS NOT NEW.is_deleted
  OR OLD.upload_status IS NOT NEW.upload_status OR OLD.schedule_status IS NOT NEW.schedule_status)
BEGIN
  UPDATE collaborations SET item_at = COALESCE(NEW.created_at, 0), item_views = NEW.views, item_short = NEW.is_short,
    item_listed = (NEW.is_public = 1 AND NEW.is_hidden = 0 AND NEW.is_deleted = 0 AND (NEW.upload_status IS NULL OR NEW.upload_status = 'ready')
      AND (NEW.schedule_status IS NULL OR NEW.schedule_status NOT IN ('scheduled', 'publishing')))
  WHERE item_kind = 'video' AND item_id = NEW.id;
END;
-- Moved to another channel: that channel is no longer a collaborator, and nobody still waiting was asked by the new owner
CREATE TRIGGER IF NOT EXISTS collaborations_video_moved AFTER UPDATE OF channel_id ON content_ownership
WHEN NEW.kind = 'video' AND NEW.channel_id IS NOT NULL AND OLD.channel_id IS NOT NEW.channel_id
BEGIN
  UPDATE collaborations SET state = CASE WHEN state = 'waiting' THEN 'cancelled' ELSE 'removed' END,
    ended_at = CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER), end_reason = 'video_moved'
  WHERE item_kind = 'video' AND item_id = NEW.id AND (state = 'waiting' OR (state = 'accepted' AND channel_id = NEW.channel_id));
  UPDATE collaborations SET owner_channel_id = NEW.channel_id WHERE item_kind = 'video' AND item_id = NEW.id;
END;
-- The index row can go and come back (a rebuild): the credit is hidden, never deleted
CREATE TRIGGER IF NOT EXISTS collaborations_video_gone AFTER DELETE ON content_ownership
WHEN OLD.kind = 'video'
BEGIN
  UPDATE collaborations SET item_listed = 0 WHERE item_kind = 'video' AND item_id = OLD.id;
END;

-- A stream's recording, by its own index row
CREATE TRIGGER IF NOT EXISTS collaborations_stream_added AFTER INSERT ON live_stream_metadata
BEGIN
  UPDATE collaborations SET item_at = COALESCE(NEW.ended_at, NEW.started_at, NEW.created_at, 0), item_short = 0,
    item_listed = (NEW.status = 'ended' AND NEW.has_recording = 1 AND NEW.visibility = 'public' AND NEW.recording_withheld = 0 AND NEW.purge_pending = 0)
  WHERE item_kind = 'stream' AND item_id = NEW.stream_id;
END;
CREATE TRIGGER IF NOT EXISTS collaborations_stream_changed
AFTER UPDATE OF status, has_recording, visibility, recording_withheld, purge_pending, started_at, ended_at, created_at ON live_stream_metadata
WHEN OLD.status IS NOT NEW.status OR OLD.has_recording IS NOT NEW.has_recording OR OLD.visibility IS NOT NEW.visibility
  OR OLD.recording_withheld IS NOT NEW.recording_withheld OR OLD.purge_pending IS NOT NEW.purge_pending
  OR OLD.started_at IS NOT NEW.started_at OR OLD.ended_at IS NOT NEW.ended_at OR OLD.created_at IS NOT NEW.created_at
BEGIN
  UPDATE collaborations SET item_at = COALESCE(NEW.ended_at, NEW.started_at, NEW.created_at, 0), item_short = 0,
    item_listed = (NEW.status = 'ended' AND NEW.has_recording = 1 AND NEW.visibility = 'public' AND NEW.recording_withheld = 0 AND NEW.purge_pending = 0)
  WHERE item_kind = 'stream' AND item_id = NEW.stream_id;
END;
CREATE TRIGGER IF NOT EXISTS collaborations_stream_gone AFTER DELETE ON live_stream_metadata
BEGIN
  UPDATE collaborations SET item_listed = 0 WHERE item_kind = 'stream' AND item_id = OLD.stream_id;
END;
