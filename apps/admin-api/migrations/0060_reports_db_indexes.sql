-- Indexes for REPORTS_DB (al-ummah-now-reports) to eliminate hourly, 5-minute, and daily
-- full table scans discovered during the 2026-12-01 spend-jump investigation.
-- Expand-only: new indexes only; nothing existing changes.

-- Hourly needs-action sweep backfillCauseKeys (errors-store.ts): reads only rows where cause_key IS NULL.
CREATE INDEX IF NOT EXISTS idx_error_actions_cause_null
  ON error_actions (status)
  WHERE cause_key IS NULL;

-- Hourly needs-action sweep openItems (errors-sweep.ts): prefix range scan on (status, item_key)
-- for caption-job:*, dlq:*, and media-transcode:* instead of reading all open rows.
CREATE INDEX IF NOT EXISTS idx_error_actions_status_key
  ON error_actions (status, item_key, updated_at DESC);

-- Daily retireCaptionReviewActions (errors-store.ts): prefix range scan on (app, item_key).
CREATE INDEX IF NOT EXISTS idx_error_actions_app_key
  ON error_actions (app, item_key);

-- 5-minute cron scheduleInviteSyncs (invites.ts): scans only open unsynced invites instead of the whole table.
CREATE INDEX IF NOT EXISTS idx_creator_invites_open_sync
  ON creator_invites (synced_at, created_at)
  WHERE delivery_status = 'sent' AND deleted_at IS NULL AND accepted_at IS NULL;

-- Admin nav badge errorCounts (errors-store.ts): skips test = 1 groups.
CREATE INDEX IF NOT EXISTS idx_error_groups_test_status
  ON error_groups (test, status, last_seen DESC);
