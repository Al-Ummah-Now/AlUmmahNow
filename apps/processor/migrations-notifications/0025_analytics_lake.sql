-- Analytics lake (owner decision 2026-12-03 "Lake plan", wiki AUN-ANALYTICS-LAKE).
--
-- Exact totals rebuilt every hour from the raw events in R2 by api-videos' admin job
-- analytics.lake-rebuild (lib/analytics/lake-rebuild.ts). Each run REPLACES the values of the
-- days it rebuilds (today and the four days before: late events are accepted for 72 h), staging
-- only the rows that changed and switching them in atomically. Day-first primary keys: a day is read, replaced and purged on its
-- key prefix, never by a scan.

-- Daily totals per entity, the same metric names as analytics_daily (views, watch_time for
-- 'video' and 'channel'; visits for site 'videos'; clicks for site 'short-links'). Kept 35 days.
CREATE TABLE IF NOT EXISTS lake_totals (
  day TEXT NOT NULL,                  -- YYYY-MM-DD (UTC event day)
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (day, entity_type, entity_id, metric)
) WITHOUT ROWID;

-- Studio reads one entity over a range of days.
CREATE INDEX IF NOT EXISTS idx_lake_totals_entity ON lake_totals (entity_type, entity_id, day);

-- Distinct qualified viewers per video and day (the Popular / Trending input). Kept 91 days.
CREATE TABLE IF NOT EXISTS lake_viewer_days (
  day TEXT NOT NULL,
  video_id TEXT NOT NULL,
  viewers INTEGER NOT NULL,
  PRIMARY KEY (day, video_id)
) WITHOUT ROWID;

-- A run's changes to one day, staged in bounded pages and then applied to lake_totals and
-- lake_viewer_days by one fenced D1 batch (the switch), which also deletes them: readers only ever
-- see a whole published run. gen = the staging run's rebuilt_at; value NULL = delete that row.
-- kind 'total' rows mirror lake_totals' key; kind 'viewers' rows are ('video', video_id, 'viewers').
CREATE TABLE IF NOT EXISTS lake_stage (
  day TEXT NOT NULL,
  gen TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL,
  PRIMARY KEY (day, gen, kind, entity_type, entity_id, metric)
) WITHOUT ROWID;

-- One row per rebuilt day: what the last rebuild read and how it compared with analytics_daily.
-- `final` = 1 once the day can no longer change (rebuilt after D+3).
CREATE TABLE IF NOT EXISTS lake_days (
  day TEXT PRIMARY KEY,
  final INTEGER NOT NULL DEFAULT 0,
  events INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  bad_lines INTEGER NOT NULL,
  objects INTEGER NOT NULL,
  rebuilt_at TEXT NOT NULL,
  reconcile TEXT                      -- JSON: { checked, mismatched, covered, sample[] }
) WITHOUT ROWID;

-- The reconcile's counters-side pass (wiki AUN-ANALYTICS-LAKE): a final day's total rows in
-- analytics_daily, read by day without a scan. Partial: only the day totals the lake rebuilds
-- (dim '' of views, watch_time, visits, clicks), not the far more numerous dimension rows.
CREATE INDEX IF NOT EXISTS idx_analytics_daily_day_totals ON analytics_daily (day, entity_type, entity_id, metric)
  WHERE dim = '' AND metric IN ('views', 'watch_time', 'visits', 'clicks');
