-- Index-backed admin lists and maintained counts (#191, #689, #1441). Expand-only.
--
-- Nothing here reads the existing rows: every new table starts empty (or, for the video count,
-- uncounted) and the queued admin job 'search.rebuild-admin-lists' (api-videos
-- lib/admin/adminListIndexes.ts) fills it in bounded steps. Until that job has finished, the readers
-- keep their previous path and say the index is not complete.

-- Counts kept by triggers, so a status page or a list total reads one row instead of counting.
-- `upto`: for a count over an existing table, the rows with rowid <= upto are counted; the backfill
-- job advances it in rowid batches, and the triggers only adjust rows it has already counted, so the
-- count is exact while the job runs. 9007199254740991 = every row (complete).
CREATE TABLE IF NOT EXISTS index_counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0,
  upto INTEGER NOT NULL DEFAULT 9007199254740991
) WITHOUT ROWID;

-- Visible (searchable) videos: the admin index status page's total (#191). Counted by the job; an
-- empty table (a new database) is complete at once.
INSERT OR IGNORE INTO index_counters (name, value, upto)
  SELECT 'search_videos:visible', 0, CASE WHEN EXISTS (SELECT 1 FROM search_videos) THEN 0 ELSE 9007199254740991 END;

CREATE TRIGGER IF NOT EXISTS index_counters_videos_added AFTER INSERT ON search_videos WHEN NEW.visible = 1
BEGIN
  UPDATE index_counters SET value = value + 1 WHERE name = 'search_videos:visible' AND NEW.rowid <= upto;
END;

CREATE TRIGGER IF NOT EXISTS index_counters_videos_removed AFTER DELETE ON search_videos WHEN OLD.visible = 1
BEGIN
  UPDATE index_counters SET value = value - 1 WHERE name = 'search_videos:visible' AND OLD.rowid <= upto;
END;

CREATE TRIGGER IF NOT EXISTS index_counters_videos_changed AFTER UPDATE OF visible ON search_videos WHEN (OLD.visible = 1) IS NOT (NEW.visible = 1)
BEGIN
  UPDATE index_counters SET value = value + (CASE WHEN NEW.visible = 1 THEN 1 ELSE -1 END)
  WHERE name = 'search_videos:visible' AND NEW.rowid <= upto;
END;

-- ---------------------------------------------------------------------------------------------
-- Creators (#689): one row per videos user with their totals, kept by triggers on the ownership
-- index (profiles, channels, videos), tier assignments and upload limit hits. Replaces the
-- people ∪ owners ∪ tier holders aggregate (every profile, channel and video per request).
-- A user is listed (is_creator) with a profile, content or a tier, as before.
CREATE TABLE IF NOT EXISTS creator_totals (
  user_id TEXT PRIMARY KEY,
  is_profile INTEGER NOT NULL DEFAULT 0,   -- a profile row that is not deleted
  channels INTEGER NOT NULL DEFAULT 0,     -- channels they own, not deleted
  videos INTEGER NOT NULL DEFAULT 0,       -- videos they own, not deleted
  tier_id TEXT,                            -- creator_tier_assignments.tier_id
  last_hit_at INTEGER,                     -- latest upload_limit_hits.hit_at (seconds)
  sort_name TEXT NOT NULL DEFAULT '',      -- lower(display name, else user name, else id)
  name_key TEXT,                           -- lower(display name)
  handle_key TEXT,                         -- lower(user name)
  email_key TEXT,                          -- lower(email)
  is_creator INTEGER GENERATED ALWAYS AS (is_profile = 1 OR channels > 0 OR videos > 0 OR tier_id IS NOT NULL) VIRTUAL,
  needs_tier INTEGER GENERATED ALWAYS AS (tier_id IS NULL AND (channels > 0 OR videos > 0)) VIRTUAL
) WITHOUT ROWID;

-- List orders (keyset pages): needs a tier first (when the default tier does not allow uploads),
-- then most videos, most channels, name.
CREATE INDEX IF NOT EXISTS idx_creator_totals_needs ON creator_totals (is_creator, needs_tier DESC, videos DESC, channels DESC, sort_name, user_id);
CREATE INDEX IF NOT EXISTS idx_creator_totals_content ON creator_totals (is_creator, videos DESC, channels DESC, sort_name, user_id);
-- One tier, no tier (tier_id IS NULL) and any tier
CREATE INDEX IF NOT EXISTS idx_creator_totals_tier ON creator_totals (tier_id, videos DESC, channels DESC, sort_name, user_id);
CREATE INDEX IF NOT EXISTS idx_creator_totals_assigned ON creator_totals (videos DESC, channels DESC, sort_name, user_id) WHERE tier_id IS NOT NULL;
-- Hit an upload limit lately: most recent first
CREATE INDEX IF NOT EXISTS idx_creator_totals_hits ON creator_totals (last_hit_at DESC, user_id) WHERE last_hit_at IS NOT NULL;
-- Search: prefix seeks of the name, user name and email
CREATE INDEX IF NOT EXISTS idx_creator_totals_name ON creator_totals (name_key) WHERE name_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_creator_totals_handle ON creator_totals (handle_key) WHERE handle_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_creator_totals_email ON creator_totals (email_key) WHERE email_key IS NOT NULL;

-- Counts of the Creators notices and tier counts, kept with creator_totals (which starts empty, so
-- they start complete at 0): creators:all, creators:needs_tier, creators:assigned, creators:no_tier
-- (creators without a tier), creators:profiles_no_tier (profiles without a tier: the tier counts'
-- "none") and creators:tier:<id>.
INSERT OR IGNORE INTO index_counters (name, value) VALUES ('creators:all', 0), ('creators:needs_tier', 0), ('creators:assigned', 0), ('creators:no_tier', 0), ('creators:profiles_no_tier', 0);

CREATE TRIGGER IF NOT EXISTS creator_totals_counted_added AFTER INSERT ON creator_totals
BEGIN
  UPDATE index_counters SET value = value + 1 WHERE name = 'creators:all' AND NEW.is_creator = 1;
  UPDATE index_counters SET value = value + 1 WHERE name = 'creators:needs_tier' AND NEW.needs_tier = 1;
  UPDATE index_counters SET value = value + 1 WHERE name = 'creators:assigned' AND NEW.tier_id IS NOT NULL;
  UPDATE index_counters SET value = value + 1 WHERE name = 'creators:no_tier' AND NEW.is_creator = 1 AND NEW.tier_id IS NULL;
  UPDATE index_counters SET value = value + 1 WHERE name = 'creators:profiles_no_tier' AND NEW.is_profile = 1 AND NEW.tier_id IS NULL;
  INSERT INTO index_counters (name, value) SELECT 'creators:tier:' || NEW.tier_id, 1 WHERE NEW.tier_id IS NOT NULL
    ON CONFLICT(name) DO UPDATE SET value = value + 1;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_counted_removed AFTER DELETE ON creator_totals
BEGIN
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:all' AND OLD.is_creator = 1;
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:needs_tier' AND OLD.needs_tier = 1;
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:assigned' AND OLD.tier_id IS NOT NULL;
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:no_tier' AND OLD.is_creator = 1 AND OLD.tier_id IS NULL;
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:profiles_no_tier' AND OLD.is_profile = 1 AND OLD.tier_id IS NULL;
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:tier:' || OLD.tier_id AND OLD.tier_id IS NOT NULL;
  -- A tier nobody holds keeps no counter (a deleted tier leaves no row; a missing counter reads 0)
  DELETE FROM index_counters WHERE name = 'creators:tier:' || OLD.tier_id AND OLD.tier_id IS NOT NULL AND value <= 0;
END;

-- Only when something counted changes (most content changes only move videos/channels of a creator
-- who stays one), and each count only when its own predicate changes: no write otherwise
CREATE TRIGGER IF NOT EXISTS creator_totals_counted_changed AFTER UPDATE OF is_profile, channels, videos, tier_id ON creator_totals
WHEN (OLD.is_creator = 1) IS NOT (NEW.is_creator = 1) OR (OLD.needs_tier = 1) IS NOT (NEW.needs_tier = 1)
  OR OLD.tier_id IS NOT NEW.tier_id OR (OLD.is_profile = 1) IS NOT (NEW.is_profile = 1)
BEGIN
  UPDATE index_counters SET value = value + (NEW.is_creator = 1) - (OLD.is_creator = 1)
  WHERE name = 'creators:all' AND (NEW.is_creator = 1) IS NOT (OLD.is_creator = 1);
  UPDATE index_counters SET value = value + (NEW.needs_tier = 1) - (OLD.needs_tier = 1)
  WHERE name = 'creators:needs_tier' AND (NEW.needs_tier = 1) IS NOT (OLD.needs_tier = 1);
  UPDATE index_counters SET value = value + (NEW.tier_id IS NOT NULL) - (OLD.tier_id IS NOT NULL)
  WHERE name = 'creators:assigned' AND (NEW.tier_id IS NOT NULL) IS NOT (OLD.tier_id IS NOT NULL);
  UPDATE index_counters SET value = value + (NEW.is_creator = 1 AND NEW.tier_id IS NULL) - (OLD.is_creator = 1 AND OLD.tier_id IS NULL)
  WHERE name = 'creators:no_tier' AND (NEW.is_creator = 1 AND NEW.tier_id IS NULL) IS NOT (OLD.is_creator = 1 AND OLD.tier_id IS NULL);
  UPDATE index_counters SET value = value + (NEW.is_profile = 1 AND NEW.tier_id IS NULL) - (OLD.is_profile = 1 AND OLD.tier_id IS NULL)
  WHERE name = 'creators:profiles_no_tier' AND (NEW.is_profile = 1 AND NEW.tier_id IS NULL) IS NOT (OLD.is_profile = 1 AND OLD.tier_id IS NULL);
  UPDATE index_counters SET value = value - 1 WHERE name = 'creators:tier:' || OLD.tier_id AND OLD.tier_id IS NOT NULL AND OLD.tier_id IS NOT NEW.tier_id;
  DELETE FROM index_counters WHERE name = 'creators:tier:' || OLD.tier_id AND OLD.tier_id IS NOT NULL AND OLD.tier_id IS NOT NEW.tier_id AND value <= 0;
  INSERT INTO index_counters (name, value) SELECT 'creators:tier:' || NEW.tier_id, 1 WHERE NEW.tier_id IS NOT NULL AND OLD.tier_id IS NOT NEW.tier_id
    ON CONFLICT(name) DO UPDATE SET value = value + 1;
END;

-- A row with nothing left (no profile, channels, videos, tier or limit hit) is deleted, so an erased
-- or departed user leaves no row behind (and creator_totals never outgrows its users)
CREATE TRIGGER IF NOT EXISTS creator_totals_pruned_changed AFTER UPDATE OF is_profile, channels, videos, tier_id, last_hit_at ON creator_totals
WHEN NEW.is_profile = 0 AND NEW.channels <= 0 AND NEW.videos <= 0 AND NEW.tier_id IS NULL AND NEW.last_hit_at IS NULL
BEGIN
  DELETE FROM creator_totals WHERE user_id = NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_pruned_added AFTER INSERT ON creator_totals
WHEN NEW.is_profile = 0 AND NEW.channels <= 0 AND NEW.videos <= 0 AND NEW.tier_id IS NULL AND NEW.last_hit_at IS NULL
BEGIN
  DELETE FROM creator_totals WHERE user_id = NEW.user_id;
END;

-- Feeds. A missing row is created with the user's id as its name; deltas apply to the counts. The
-- backfill job recomputes every existing user in one statement each, after which the deltas keep
-- the row exact. Each feed writes one statement, and only when its value changes.
CREATE TRIGGER IF NOT EXISTS creator_totals_content_added AFTER INSERT ON content_ownership
WHEN NEW.kind IN ('channel', 'video') AND NEW.is_deleted = 0 AND NEW.owner_id IS NOT NULL
BEGIN
  INSERT INTO creator_totals (user_id, sort_name, channels, videos) VALUES (NEW.owner_id, lower(NEW.owner_id), NEW.kind = 'channel', NEW.kind = 'video')
  ON CONFLICT(user_id) DO UPDATE SET channels = channels + excluded.channels, videos = videos + excluded.videos;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_content_removed AFTER DELETE ON content_ownership
WHEN OLD.kind IN ('channel', 'video') AND OLD.is_deleted = 0 AND OLD.owner_id IS NOT NULL
BEGIN
  UPDATE creator_totals SET channels = channels - (OLD.kind = 'channel'), videos = videos - (OLD.kind = 'video') WHERE user_id = OLD.owner_id;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_content_changed AFTER UPDATE OF owner_id, is_deleted ON content_ownership
WHEN NEW.kind IN ('channel', 'video') AND (OLD.owner_id IS NOT NEW.owner_id OR OLD.is_deleted IS NOT NEW.is_deleted)
BEGIN
  UPDATE creator_totals SET channels = channels - (OLD.kind = 'channel'), videos = videos - (OLD.kind = 'video')
  WHERE user_id = OLD.owner_id AND OLD.is_deleted = 0;
  INSERT INTO creator_totals (user_id, sort_name, channels, videos)
  SELECT NEW.owner_id, lower(NEW.owner_id), NEW.kind = 'channel', NEW.kind = 'video' WHERE NEW.owner_id IS NOT NULL AND NEW.is_deleted = 0
  ON CONFLICT(user_id) DO UPDATE SET channels = channels + excluded.channels, videos = videos + excluded.videos;
END;

-- A soft-deleted profile keeps no name, user name or email keys (as the admin lists job recomputes it)
CREATE TRIGGER IF NOT EXISTS creator_totals_profile_added AFTER INSERT ON content_ownership WHEN NEW.kind = 'profile'
BEGIN
  INSERT INTO creator_totals (user_id, is_profile, sort_name, name_key, handle_key, email_key)
  VALUES (NEW.id, NEW.is_deleted = 0,
    CASE WHEN NEW.is_deleted = 0 THEN lower(COALESCE(NEW.admin_title, NEW.handle, NEW.id)) ELSE lower(NEW.id) END,
    CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.admin_title) END, CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.handle) END,
    CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.email) END)
  ON CONFLICT(user_id) DO UPDATE SET is_profile = excluded.is_profile, sort_name = excluded.sort_name,
    name_key = excluded.name_key, handle_key = excluded.handle_key, email_key = excluded.email_key
  WHERE creator_totals.is_profile IS NOT excluded.is_profile OR creator_totals.sort_name IS NOT excluded.sort_name
    OR creator_totals.name_key IS NOT excluded.name_key OR creator_totals.handle_key IS NOT excluded.handle_key
    OR creator_totals.email_key IS NOT excluded.email_key;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_profile_changed AFTER UPDATE OF is_deleted, admin_title, handle, email ON content_ownership
WHEN NEW.kind = 'profile' AND (OLD.is_deleted IS NOT NEW.is_deleted OR OLD.admin_title IS NOT NEW.admin_title
  OR OLD.handle IS NOT NEW.handle OR OLD.email IS NOT NEW.email)
BEGIN
  INSERT INTO creator_totals (user_id, is_profile, sort_name, name_key, handle_key, email_key)
  VALUES (NEW.id, NEW.is_deleted = 0,
    CASE WHEN NEW.is_deleted = 0 THEN lower(COALESCE(NEW.admin_title, NEW.handle, NEW.id)) ELSE lower(NEW.id) END,
    CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.admin_title) END, CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.handle) END,
    CASE WHEN NEW.is_deleted = 0 THEN lower(NEW.email) END)
  ON CONFLICT(user_id) DO UPDATE SET is_profile = excluded.is_profile, sort_name = excluded.sort_name,
    name_key = excluded.name_key, handle_key = excluded.handle_key, email_key = excluded.email_key
  WHERE creator_totals.is_profile IS NOT excluded.is_profile OR creator_totals.sort_name IS NOT excluded.sort_name
    OR creator_totals.name_key IS NOT excluded.name_key OR creator_totals.handle_key IS NOT excluded.handle_key
    OR creator_totals.email_key IS NOT excluded.email_key;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_profile_removed AFTER DELETE ON content_ownership WHEN OLD.kind = 'profile'
BEGIN
  UPDATE creator_totals SET is_profile = 0, sort_name = lower(user_id), name_key = NULL, handle_key = NULL, email_key = NULL WHERE user_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_tier_added AFTER INSERT ON creator_tier_assignments
BEGIN
  INSERT INTO creator_totals (user_id, tier_id, sort_name) VALUES (NEW.user_id, NEW.tier_id, lower(NEW.user_id))
  ON CONFLICT(user_id) DO UPDATE SET tier_id = excluded.tier_id WHERE creator_totals.tier_id IS NOT excluded.tier_id;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_tier_changed AFTER UPDATE OF user_id, tier_id ON creator_tier_assignments
WHEN OLD.user_id IS NOT NEW.user_id OR OLD.tier_id IS NOT NEW.tier_id
BEGIN
  UPDATE creator_totals SET tier_id = NULL WHERE user_id = OLD.user_id AND OLD.user_id IS NOT NEW.user_id;
  INSERT INTO creator_totals (user_id, tier_id, sort_name) VALUES (NEW.user_id, NEW.tier_id, lower(NEW.user_id))
  ON CONFLICT(user_id) DO UPDATE SET tier_id = excluded.tier_id WHERE creator_totals.tier_id IS NOT excluded.tier_id;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_tier_removed AFTER DELETE ON creator_tier_assignments
BEGIN
  UPDATE creator_totals SET tier_id = NULL WHERE user_id = OLD.user_id AND tier_id IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS creator_totals_limit_hit AFTER INSERT ON upload_limit_hits
BEGIN
  INSERT INTO creator_totals (user_id, last_hit_at, sort_name) VALUES (NEW.user_id, NEW.hit_at, lower(NEW.user_id))
  ON CONFLICT(user_id) DO UPDATE SET last_hit_at = excluded.last_hit_at
  WHERE creator_totals.last_hit_at IS NULL OR excluded.last_hit_at > creator_totals.last_hit_at;
END;

-- A pruned or erased hit that was the latest: the next latest by key (idx_upload_limit_hits_user), or
-- NULL, which lets the prune trigger drop a row with nothing else left
CREATE TRIGGER IF NOT EXISTS creator_totals_limit_hit_removed AFTER DELETE ON upload_limit_hits
BEGIN
  UPDATE creator_totals SET last_hit_at = (SELECT MAX(hit_at) FROM upload_limit_hits WHERE user_id = OLD.user_id)
  WHERE user_id = OLD.user_id AND last_hit_at = OLD.hit_at
    AND last_hit_at IS NOT (SELECT MAX(hit_at) FROM upload_limit_hits WHERE user_id = OLD.user_id);
END;

-- ---------------------------------------------------------------------------------------------
-- Community posts for the admin list (#689): every post that is not deleted, drafts and scheduled
-- ones included (search_posts holds published posts only). Written with the search sync of each
-- post write (shared-types search/admin-posts.ts), version-guarded like the other indexes.
CREATE TABLE IF NOT EXISTS admin_posts (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL,
  owner_id TEXT,
  type TEXT,
  status TEXT,
  text TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',   -- the words of text as site search stores them (buildIndexText: Arabic folded, articles stripped too)
  likes INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,                         -- as stored (ISO)
  created_ms INTEGER NOT NULL DEFAULT 0,   -- for the order
  source_version INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_admin_posts_created ON admin_posts (created_ms DESC, id);
CREATE INDEX IF NOT EXISTS idx_admin_posts_channel ON admin_posts (channel_id, created_ms DESC, id);
CREATE INDEX IF NOT EXISTS idx_admin_posts_owner ON admin_posts (owner_id, created_ms DESC, id);

-- Word search of the post text (matches are read by rowid, so the cost follows the matches)
CREATE VIRTUAL TABLE IF NOT EXISTS admin_posts_fts USING fts5 (search_text, content = 'admin_posts', content_rowid = 'rowid', tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');

CREATE TRIGGER IF NOT EXISTS admin_posts_fts_added AFTER INSERT ON admin_posts
BEGIN
  INSERT INTO admin_posts_fts (rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
END;

CREATE TRIGGER IF NOT EXISTS admin_posts_fts_removed AFTER DELETE ON admin_posts
BEGIN
  INSERT INTO admin_posts_fts (admin_posts_fts, rowid, search_text) VALUES ('delete', OLD.rowid, OLD.search_text);
END;

CREATE TRIGGER IF NOT EXISTS admin_posts_fts_changed AFTER UPDATE OF search_text ON admin_posts WHEN OLD.search_text IS NOT NEW.search_text
BEGIN
  INSERT INTO admin_posts_fts (admin_posts_fts, rowid, search_text) VALUES ('delete', OLD.rowid, OLD.search_text);
  INSERT INTO admin_posts_fts (rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
END;

-- ---------------------------------------------------------------------------------------------
-- Playlists (#1441): personal playlists by owner, newest change first (GET /api/playlists?mine=true
-- and the public profile), and a title search over a channel's playlists without loading them:
-- search_text is every name of the playlist (title, name, translations), NFKC and lower-cased,
-- written by the ownership sync (NULL on rows written before; the playlist ownership rebuild fills it).
ALTER TABLE content_ownership ADD COLUMN search_text TEXT;
CREATE INDEX IF NOT EXISTS idx_content_ownership_owner_updated ON content_ownership (kind, owner_id, COALESCE(updated_at, 0), id) WHERE kind = 'playlist' AND channel_id IS NULL;

-- ---------------------------------------------------------------------------------------------
-- A new database has nothing to fill: its rows are all written from here on, through the triggers
-- above and the post sync, so both admin lists read their index at once. A database with users,
-- channels, videos or posts waits for the 'search.rebuild-admin-lists' admin job, which sets these.
INSERT INTO search_meta (key, value, updated_at)
SELECT 'admin-index:complete:creators', 'empty at migration 0154', 0
WHERE NOT EXISTS (SELECT 1 FROM content_ownership WHERE kind IN ('profile', 'channel', 'video'))
  AND NOT EXISTS (SELECT 1 FROM creator_tier_assignments)
  AND NOT EXISTS (SELECT 1 FROM upload_limit_hits)
ON CONFLICT(key) DO NOTHING;
INSERT INTO search_meta (key, value, updated_at)
SELECT 'admin-index:complete:posts', 'empty at migration 0154', 0
WHERE NOT EXISTS (SELECT 1 FROM content_ownership WHERE kind = 'channel')
  AND NOT EXISTS (SELECT 1 FROM search_posts)
ON CONFLICT(key) DO NOTHING;
