-- Needs action by cause (#2198): an item's cause is its group (reporter + kind) plus the normalised
-- failure reason (errors-store.ts causeKeyFor). The Needs action tab, its badge and "Retry all" work
-- per cause, not per item. Rows written before this migration get their cause from the hourly sweep
-- (errors-sweep.ts backfillCauseKeys); until then they count as one cause per group.
ALTER TABLE error_actions ADD COLUMN cause_key TEXT;

-- Open items per cause (counts, the cause list, Retry all)
CREATE INDEX IF NOT EXISTS idx_error_actions_open_cause ON error_actions (status, group_id, cause_key, updated_at);
