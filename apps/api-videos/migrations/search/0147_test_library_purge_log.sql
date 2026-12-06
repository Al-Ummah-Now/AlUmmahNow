-- Test-library purge audit (QA / stage only; 2026-12-06 incident: a stale deployment's purge deleted the
-- stage seed's Bunny videos and its deletions were logged at info only, which stage does not keep).
-- One row per Bunny video the purge deleted (lib/uploads/testLibraryPurge.ts), kept 90 days; the admin
-- purge panel lists the newest. Expand-only: a new table, nothing existing changes.
CREATE TABLE IF NOT EXISTS test_library_purge_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  at TEXT NOT NULL,
  bunny_guid TEXT NOT NULL,
  title TEXT,
  bunny_status INTEGER,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_test_library_purge_log_at ON test_library_purge_log (at);
