-- Retention purges (Platform settings → Retention, "Purge now"): one row per run of a purge, made by the
-- schedule or by a super admin, so every run shows its progress (queued → running step N of M → done or
-- failed with the reason) without a reload. admin-api lib/retention-purge.ts; shared-types retention-purge.ts.
--   purge       'restorable' (soft deletes past the restore window) | 'errors' (Errors page data past its window)
--   trigger     'schedule' | 'manual'
--   status      'queued' | 'running' | 'succeeded' | 'failed'
--   steps_done  steps finished (done or failed), of steps_total
--   step        the step running now (null before the first and once finished)
--   steps       JSON { step: { purged, failed, error?, jobId? } }
--   error       why the run failed (the failed steps' reasons)
--   actor_id    who pressed "Purge now" (null for the schedule)
CREATE TABLE IF NOT EXISTS retention_purge_runs (
  id TEXT PRIMARY KEY,
  purge TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  steps_done INTEGER NOT NULL DEFAULT 0,
  steps_total INTEGER NOT NULL,
  step TEXT,
  steps TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

-- One open run per purge: a second start (a click while one runs, or the schedule meeting a manual run)
-- hits this and returns the open one
CREATE UNIQUE INDEX IF NOT EXISTS idx_retention_purge_runs_open ON retention_purge_runs (purge) WHERE status IN ('queued', 'running');

-- The latest run of each purge (the card), newest first
CREATE INDEX IF NOT EXISTS idx_retention_purge_runs_latest ON retention_purge_runs (purge, created_at DESC);

-- Runs left behind by a stopped Worker: the 5-minute cron finds open runs not touched for a while and resumes them
CREATE INDEX IF NOT EXISTS idx_retention_purge_runs_stale ON retention_purge_runs (updated_at) WHERE status IN ('queued', 'running');

-- The restorable purge's invites step (lib/invite-erase.ts dueRevokedInvites): revoked invites only, oldest first,
-- without walking the live ones
CREATE INDEX IF NOT EXISTS idx_creator_invites_deleted ON creator_invites (deleted_at) WHERE deleted_at IS NOT NULL;
