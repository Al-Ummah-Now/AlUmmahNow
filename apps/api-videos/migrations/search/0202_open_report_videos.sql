-- The videos with a report that waits for a decision (docs/features/ads.md §adsAllowed on a video): no ad shows beside them.
-- A copy of what REPORTS_DB says, kept by shared-types/src/open-reports.ts, so that opening a video asks one database.
-- Expand-only: two new tables.
CREATE TABLE IF NOT EXISTS open_report_videos (
  video_id TEXT PRIMARY KEY
) WITHOUT ROWID;

-- When admin-api's 5-minute run last compared the whole copy (epoch ms it began). None, or an old one: the copy is not
-- believed and no video has ads beside it.
CREATE TABLE IF NOT EXISTS open_report_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_run_at INTEGER NOT NULL
);
