-- The videos with a report that waits for a decision (docs/features/ads.md §adsAllowed on a video): no ad shows beside them.
-- A copy of what REPORTS_DB says, kept by shared-types/src/open-reports.ts, so that opening a video asks one database.
-- Expand-only: one new table.
CREATE TABLE IF NOT EXISTS open_report_videos (
  video_id TEXT PRIMARY KEY,
  -- Epoch ms of when REPORTS_DB was last asked and said so: an older look never removes a newer one
  seen_at INTEGER NOT NULL
) WITHOUT ROWID;
