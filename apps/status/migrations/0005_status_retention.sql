-- Settings the status Worker reads that admins change in the videos admin.
-- admin-api writes them (it binds STATUS_DB):
--   retention-soft-delete  the restore window (Platform settings → Retention, #1432) as
--                          { days, promises: [{ before, days }] } (each item keeps the window it was
--                          deleted under); the daily prune purges deleted incidents and webhooks
--                          after it (30 days when the row is missing)
-- IF NOT EXISTS: the same table as 0004_status_settings (Alert recipients, #1433), whichever lands first.
CREATE TABLE IF NOT EXISTS status_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
