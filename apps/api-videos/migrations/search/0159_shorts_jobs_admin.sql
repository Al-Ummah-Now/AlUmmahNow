-- The videos admin's Shorts jobs page (Operations › Shorts jobs; AUN-SHORTS-SUGGEST / AUN-SHORTS-EXTRACT
-- "Admin jobs"): a run's round and queue attempt, the prompt version it ran with, how many suggestions it
-- wrote, a short log per job, and created_at indexes so the page's range queries never scan a table.
-- Expand-only.

-- 1 for the first try; an admin Retry of a failed run starts the next round (same run id)
ALTER TABLE short_suggestion_runs ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
-- The processor's queue attempt in the current round (0 until the analysis starts)
ALTER TABLE short_suggestion_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0;
-- SHORT_SUGGEST_PROMPT_VERSION when the run was asked for (null: runs before this migration)
ALTER TABLE short_suggestion_runs ADD COLUMN prompt_version INTEGER;
-- Suggestions the run wrote when it finished (null: not finished, or before this migration)
ALTER TABLE short_suggestion_runs ADD COLUMN suggestions_made INTEGER;
-- 0 when an admin Retry runs it again free of charge (the owner's hours are not charged twice)
ALTER TABLE short_suggestion_runs ADD COLUMN charge INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_created ON short_suggestion_runs (created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_status_created ON short_suggestion_runs (status, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_channel_created ON short_suggestion_runs (channel_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_extractions_created ON short_extractions (created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_short_extractions_status_created ON short_extractions (status, created_at DESC, id);
-- "Allowances this month": the month's use per owner without reading other months
CREATE INDEX IF NOT EXISTS idx_short_suggestion_runs_month_owner ON short_suggestion_runs (counted_month, owner_id);
CREATE INDEX IF NOT EXISTS idx_short_extractions_month_owner ON short_extractions (counted_month, owner_id);
CREATE INDEX IF NOT EXISTS idx_short_extractions_suggestion ON short_extractions (suggestion_id) WHERE suggestion_id IS NOT NULL;

-- What happened to a job, newest SHORTS_JOB_LOG_LIMIT lines per job (older ones are pruned on write).
-- event is a code (shared-types SHORTS_JOB_LOG_EVENTS); detail a reason code or a short plain fact.
CREATE TABLE IF NOT EXISTS shorts_job_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_kind TEXT NOT NULL CHECK (job_kind IN ('suggest', 'extract')),
  job_id TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 1,
  attempt INTEGER,
  at TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT,
  actor_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_shorts_job_log_job ON shorts_job_log (job_kind, job_id, id);
