-- The featured video on Home and Explore (wiki AUN-FEED-RANKING §3, rollout phase 1; FR-D F1–F12).
-- Expand-only: three new tables beside E07's discovery curation tables (0068); nothing existing changes.
-- Written by admin-api (videos admin › Discovery › Featured video, audited); read by api-videos
-- GET /api/discovery/featured with a 60 s isolate cache.

-- Manual pins. surface: 'home' | 'explore'. audience × language target the viewer (F4).
-- Highest priority wins, ties go to the newest pin (F11). Removing a pin is a soft delete
-- (deleted_at), restorable for 30 days; an expired or removed pin is purged after 30 days.
CREATE TABLE IF NOT EXISTS featured_pins (
  id TEXT PRIMARY KEY,
  surface TEXT NOT NULL CHECK (surface IN ('home', 'explore')),
  video_id TEXT NOT NULL,
  audience TEXT NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'guests', 'signed_in', 'subscribers', 'not_subscribed')),
  language TEXT NOT NULL DEFAULT 'any' CHECK (language IN ('any', 'en', 'ar')),
  priority INTEGER NOT NULL DEFAULT 50 CHECK (priority BETWEEN 1 AND 100),
  starts_at INTEGER,
  ends_at INTEGER,
  note TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_featured_pins_surface ON featured_pins (surface, deleted_at, priority);

-- Manual or Automatic per surface (F1: Automatic until the first pin is added).
CREATE TABLE IF NOT EXISTS featured_settings (
  surface TEXT PRIMARY KEY CHECK (surface IN ('home', 'explore')),
  mode TEXT NOT NULL CHECK (mode IN ('automatic', 'manual')),
  updated_by TEXT,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- "Never feature automatically" (F8): the automatic pick skips these; a manual pin still may.
CREATE TABLE IF NOT EXISTS featured_never (
  video_id TEXT PRIMARY KEY,
  reason TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

-- F8: the video the web app's hard-coded HOME_HERO_EXCLUDED kept off the home hero moves here.
INSERT OR IGNORE INTO featured_never (video_id, reason, created_by, created_at)
VALUES ('e42e5deb-c86a-40b0-b8ec-6072fc550dba', 'Kept off the home hero before this list existed', 'system', 1796256000000);
