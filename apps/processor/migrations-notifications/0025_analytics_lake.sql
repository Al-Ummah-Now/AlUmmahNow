-- Analytics lake (owner decision 2026-12-03 "Lake plan", wiki AUN-ANALYTICS-LAKE).
--
-- Exact totals rebuilt every hour from the raw events in R2 by api-videos' admin job
-- analytics.lake-rebuild (lib/analytics/lake-rebuild.ts), for today and the four days before (late
-- events are accepted for 72 h).
--
-- Generations: a run writes a day's complete totals as a new generation (gen = the run's snapshot,
-- an ISO time) in bounded pages, then switches the day to it by updating ONE row, lake_days.gen
-- (lake_days.viewers_gen for the viewer counts). Readers join lake_days and read only the active
-- generation, so they see a whole run's totals or the previous run's, never a mix. Generations
-- that are no longer active are deleted afterwards in bounded pages. Day-first primary keys: a day
-- and generation is written, read and deleted on its key prefix, never by a scan.

-- Daily totals per entity, the same metric names as analytics_daily (views, watch_time for
-- 'video' and 'channel'; visits for site 'videos'; clicks for site 'short-links'). Kept 35 days.
CREATE TABLE IF NOT EXISTS lake_totals (
  day TEXT NOT NULL,                  -- YYYY-MM-DD (UTC event day)
  gen TEXT NOT NULL,                  -- the run that wrote it; read only when it is lake_days.gen
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (day, gen, entity_type, entity_id, metric)
) WITHOUT ROWID;

-- Studio reads one entity over a range of days (then keeps the rows of each day's active gen).
CREATE INDEX IF NOT EXISTS idx_lake_totals_entity ON lake_totals (entity_type, entity_id, day, gen);

-- Distinct qualified viewers per video and day (the Popular / Trending input). Kept 91 days.
CREATE TABLE IF NOT EXISTS lake_viewer_days (
  day TEXT NOT NULL,
  gen TEXT NOT NULL,                  -- read only when it is lake_days.viewers_gen
  video_id TEXT NOT NULL,
  viewers INTEGER NOT NULL,
  PRIMARY KEY (day, gen, video_id)
) WITHOUT ROWID;

-- One row per rebuilt day: its active generations, what the last rebuild read, and how the final
-- day compared with analytics_daily. checked_at (the last run that published the day) fences the
-- switch: an older run never replaces a newer one's.
CREATE TABLE IF NOT EXISTS lake_days (
  day TEXT PRIMARY KEY,
  final INTEGER NOT NULL DEFAULT 0,   -- 1 once the day can no longer change (rebuilt after D+3)
  events INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  bad_lines INTEGER NOT NULL,
  objects INTEGER NOT NULL,
  gen TEXT NOT NULL,                  -- active lake_totals generation
  fingerprint TEXT NOT NULL,          -- of that generation's rows (an unchanged day is not rewritten)
  viewers_gen TEXT NOT NULL,          -- active lake_viewer_days generation
  viewers_fingerprint TEXT NOT NULL,
  viewers_final INTEGER NOT NULL DEFAULT 0, -- 1: counts final, the day's viewer pairs are deleted from R2
  checked_at TEXT NOT NULL,
  reconcile TEXT                      -- JSON: { checked, mismatched, covered, sample[] } for gen
) WITHOUT ROWID;

-- The reconcile's counters-side pass (wiki AUN-ANALYTICS-LAKE): a final day's total rows in
-- analytics_daily, read by day without a scan. Partial: only the day totals the lake rebuilds
-- (dim '' of views, watch_time, visits, clicks), not the far more numerous dimension rows.
CREATE INDEX IF NOT EXISTS idx_analytics_daily_day_totals ON analytics_daily (day, entity_type, entity_id, metric)
  WHERE dim = '' AND metric IN ('views', 'watch_time', 'visits', 'clicks');
