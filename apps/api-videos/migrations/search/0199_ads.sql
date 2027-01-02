-- Our own ads (wiki AUN-ADS §4; docs/features/ads.md): sponsors, campaigns and their versions, where ads are off, the
-- platforms that are on, and the daily totals. Written by admin-api (/api/ads, audited), read by api-videos (GET /api/ads).
-- Expand-only: seven new tables. Times are ISO text in UTC, as in the approval tables.
CREATE TABLE IF NOT EXISTS ad_sponsors (
  id TEXT PRIMARY KEY,
  name_en TEXT NOT NULL,
  name_ar TEXT NOT NULL,
  website TEXT NOT NULL,
  -- own: our own apps and pages
  kind TEXT NOT NULL CHECK (kind IN ('sponsor', 'own')),
  -- Only our team sees it. Never a contact person, a price or a contract
  internal_note TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Refused after a report: none of its ads can be proposed again
  refused_at TEXT,
  refused_by TEXT,
  refuse_reason TEXT,
  deleted_at TEXT,
  deleted_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_ad_sponsors_created ON ad_sponsors (created_at, id);

CREATE TABLE IF NOT EXISTS ad_campaigns (
  id TEXT PRIMARY KEY,
  sponsor_id TEXT NOT NULL,
  -- Only our team sees it
  name TEXT NOT NULL,
  -- "Waiting for approval" is its open request (workflow_requests), "ended" is its dates: neither is stored
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'stopped')),
  -- The newest version, and the one that was approved: only that one is ever shown
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  approved_revision INTEGER CHECK (approved_revision <= revision),
  approved_at TEXT,
  approved_by TEXT,
  -- The dates of the approved version, for the index
  starts_at TEXT,
  ends_at TEXT,
  stopped_at TEXT,
  -- An account, or 'system' (the daily link check)
  stopped_by TEXT,
  stop_reason TEXT,
  -- The daily link check: when, how many times in a row it failed, and why
  link_checked_at TEXT,
  link_failures INTEGER NOT NULL DEFAULT 0,
  link_problem TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT,
  CHECK (status <> 'approved' OR (approved_revision IS NOT NULL AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND stopped_at IS NULL)),
  CHECK (status <> 'stopped' OR (stopped_at IS NOT NULL AND stop_reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_live ON ad_campaigns (ends_at) WHERE status = 'approved' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_created ON ad_campaigns (created_at, id);
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_sponsor ON ad_campaigns (sponsor_id);

-- One version of a campaign: everything people see, and where and when. Never changed: a change is a new version, and the
-- sponsor's names are kept as they were, so what was approved is what is shown
CREATE TABLE IF NOT EXISTS ad_campaign_revisions (
  campaign_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  sponsor_id TEXT NOT NULL,
  sponsor_name_en TEXT NOT NULL,
  sponsor_name_ar TEXT NOT NULL,
  sponsor_kind TEXT NOT NULL CHECK (sponsor_kind IN ('sponsor', 'own')),
  sponsor_website TEXT NOT NULL,
  -- Who paid, only when that is not the sponsor
  paid_by_en TEXT,
  paid_by_ar TEXT,
  link_url TEXT NOT NULL,
  image_key TEXT NOT NULL,
  -- JSON lists
  surfaces TEXT NOT NULL,
  platforms TEXT NOT NULL,
  languages TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  weight INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 3),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (ends_at > starts_at),
  PRIMARY KEY (campaign_id, revision)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS ad_campaign_revisions_no_update BEFORE UPDATE ON ad_campaign_revisions
BEGIN SELECT RAISE(ABORT, 'ad_campaign_revisions is append-only'); END;

-- The texts of one version in one language. Hide, count and report use this id
CREATE TABLE IF NOT EXISTS ad_creatives (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('en', 'ar')),
  headline TEXT NOT NULL,
  body TEXT,
  alt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (campaign_id, revision, language)
);
CREATE TRIGGER IF NOT EXISTS ad_creatives_no_update BEFORE UPDATE ON ad_creatives
BEGIN SELECT RAISE(ABORT, 'ad_creatives is append-only'); END;

-- Counts only: nothing about a person, a device or a video
CREATE TABLE IF NOT EXISTS ad_daily_totals (
  -- US Eastern
  day TEXT NOT NULL,
  creative_id TEXT NOT NULL,
  surface TEXT NOT NULL,
  platform TEXT NOT NULL,
  language TEXT NOT NULL,
  shown INTEGER NOT NULL DEFAULT 0,
  opened INTEGER NOT NULL DEFAULT 0,
  -- 1: Analytics Engine kept a sample of that day
  estimated INTEGER NOT NULL DEFAULT 0 CHECK (estimated IN (0, 1)),
  PRIMARY KEY (day, creative_id, surface, platform, language)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ad_daily_totals_creative ON ad_daily_totals (creative_id, day);

-- No ads beside this video, or beside any video of this channel
CREATE TABLE IF NOT EXISTS ad_exclusions (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('video', 'channel')),
  entity_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
) WITHOUT ROWID;

-- The platforms that get ads while the switch is on. No row: off
CREATE TABLE IF NOT EXISTS ad_platforms (
  platform TEXT PRIMARY KEY CHECK (platform IN ('web', 'android', 'ios', 'macos', 'desktop', 'tv')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
