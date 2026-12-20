-- One wake of the caption jobs waiting for the budget, started by a Caption settings save that adds
-- budget (api-videos saveCaptionSettingsAndResume). The processor (captions/budget-resume.ts) writes
-- what each round did: how many jobs it started and how many still wait. The admin's save notice reads
-- it to say "20 started, 712 still waiting for budget" once the first round ran, not a guess.
-- state: 'queued' (message sent, no round yet), 'running' (more rounds follow while the budget lasts),
-- 'done' (no more rounds), 'failed' (the wake gave up; the Errors page has Retry).
-- Expand-only: a new table. Older code never reads it.
CREATE TABLE IF NOT EXISTS caption_budget_resumes (
  id TEXT PRIMARY KEY,
  requested_by TEXT,
  requested_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'failed')),
  waiting INTEGER NOT NULL DEFAULT 0,
  started INTEGER NOT NULL DEFAULT 0,
  still_waiting INTEGER,
  rounds INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
) WITHOUT ROWID;
