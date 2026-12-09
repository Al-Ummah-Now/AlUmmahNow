-- Settings the status Worker reads that admins change in the videos admin (#1433).
-- admin-api writes them (it binds STATUS_DB); the Worker reads a row only when it mails an alert.
--   alert-recipients  JSON list of addresses for the direct outage mail (Platform settings → Alert recipients)
-- IF NOT EXISTS: Retention (#1432) adds the same table in its own migration, whichever lands first.
CREATE TABLE IF NOT EXISTS status_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
