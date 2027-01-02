-- One table for direct ads (docs/features/ads.md): an ad is its media, its link, where, when and its priority. It takes the
-- place of the sponsors, campaigns, versions, texts and platforms of 0199, which no release ever had: nothing is carried over.
DROP TRIGGER IF EXISTS ad_campaign_revisions_no_update;
DROP TRIGGER IF EXISTS ad_creatives_no_update;
DROP TABLE IF EXISTS ad_creatives;
DROP TABLE IF EXISTS ad_campaign_revisions;
DROP TABLE IF EXISTS ad_campaigns;
DROP TABLE IF EXISTS ad_sponsors;
DROP TABLE IF EXISTS ad_platforms;
DROP TABLE IF EXISTS ad_daily_totals;

-- Written by admin-api (/api/ads, audited), read by api-videos (GET /api/ads). Times are ISO text in UTC
CREATE TABLE IF NOT EXISTS ads (
  -- Hide, count and report use it
  id TEXT PRIMARY KEY,
  -- Whose link it is, as the card says: its domain, or the app's name for a page in a store
  name TEXT NOT NULL,
  link_url TEXT NOT NULL,
  -- The picture, or the still of the video
  image_key TEXT NOT NULL,
  video_key TEXT,
  on_home INTEGER NOT NULL CHECK (on_home IN (0, 1)),
  on_watch INTEGER NOT NULL CHECK (on_watch IN (0, 1)),
  -- Null: from the start, and until it is turned off. The end is the first moment it no longer shows
  starts_at TEXT,
  ends_at TEXT,
  -- 3 high, 2 normal, 1 low
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  -- The daily look at the link: when, and how many days in a row it failed
  link_checked_at TEXT,
  link_failures INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (on_home + on_watch > 0),
  CHECK (ends_at > starts_at)
);

-- Counts only: nothing about a person, a device or a video
CREATE TABLE IF NOT EXISTS ad_daily_totals (
  ad_id TEXT NOT NULL,
  -- US Eastern
  day TEXT NOT NULL,
  shown INTEGER NOT NULL DEFAULT 0,
  opened INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ad_id, day)
) WITHOUT ROWID;

ALTER TABLE ad_exclusions DROP COLUMN reason;

-- Saving an ad turns it on: nothing asks for an approval any more
UPDATE workflow_requests SET status = 'expired', open_key = NULL WHERE action_type = 'ads.campaign.approve' AND status = 'pending';
