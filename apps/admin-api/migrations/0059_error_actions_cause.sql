-- Needs action by cause (#2198): an item's cause is its group (reporter + kind) plus the normalised
-- failure reason (errors-store.ts causeKeyFor). The Needs action tab, its badge and "Retry all" work
-- per cause, not per item. Rows written before this migration get their cause from the hourly sweep
-- (errors-sweep.ts backfillCauseKeys); until then they count as one cause per group.
ALTER TABLE error_actions ADD COLUMN cause_key TEXT;

-- Open items per cause (counts, the cause list, Retry all)
CREATE INDEX IF NOT EXISTS idx_error_actions_open_cause ON error_actions (status, group_id, cause_key, updated_at);

-- The Retry all run that queued an item (errors-causes.ts): a run retries only the items it was
-- started with and the admin who started it may retry, never items that joined the cause later
ALTER TABLE error_actions ADD COLUMN retry_run TEXT;
CREATE INDEX IF NOT EXISTS idx_error_actions_retry_run ON error_actions (retry_run, status);
