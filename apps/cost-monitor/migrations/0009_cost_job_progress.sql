-- Manual triggers and their progress (owner 2026-12-09: "there should always be manual triggers",
-- "and progress tracking"). One row per run someone asked for: an admin's "Run now" or "Read again
-- now", or the re-read admin-api queues after a credential is saved or tested and passes. admin-api
-- writes it (queued) when it queues the job with the row's id; cost-monitor updates it while the job
-- runs; the Costs page polls it. Scheduled runs write none (cost_job_runs keeps their outcome).
-- Expand-only: an older collector ignores the table and the job's extra `run` field.
CREATE TABLE IF NOT EXISTS cost_job_progress (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL,              -- hourly | daily | containers | bunny | resend | account | ai | plans
  day TEXT,                       -- the job's UTC day (product jobs)
  job_key TEXT NOT NULL,          -- shared-types costJobKey: one run per key at a time
  credential TEXT,                -- the credential a re-read is for (cloudflare | cloudflare_old)
  origin TEXT NOT NULL,           -- run_now | read_again | credential_saved | credential_tested
  requested_by TEXT,              -- the admin's user id
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'retrying', 'ok', 'skipped', 'failed')),
  step TEXT,                      -- day | earlier | run
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0, -- days tried but still not readable (no token, refused): a partial run
  range_from TEXT,                -- the first and last day the run reads
  range_to TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  detail TEXT,                    -- the reason of a failure or a skip; never a key or a body
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cost_job_progress_queued ON cost_job_progress (queued_at);
CREATE INDEX IF NOT EXISTS idx_cost_job_progress_key ON cost_job_progress (job_key, status);

-- The re-read passes ask for a source's days of a month (daysToFinalize, daysToRetry, the ledger):
-- the primary key (source, account_id, day) cannot range over day without the account
CREATE INDEX IF NOT EXISTS idx_cost_source_days_source_day ON cost_source_days (source, day);
