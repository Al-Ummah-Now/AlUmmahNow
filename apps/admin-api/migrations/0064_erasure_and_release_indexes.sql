-- REPORTS_DB indexes found by the QA D1 cost audit (2026-12, #2289). Expand-only: new indexes, nothing
-- else changes.

-- Account erasure (processor erasure/user-traces.ts) rewrites an erased user's error refs and
-- diagnostics by user_id. Neither column had an index, so each erasure read both tables whole: on QA,
-- where the E2E suites delete their run accounts every day, about 90,000 rows per erasure and the
-- reports database's largest reader in the week before the account move.
CREATE INDEX IF NOT EXISTS idx_error_refs_user ON error_refs (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_error_diagnostics_user ON error_diagnostics (user_id) WHERE user_id IS NOT NULL;

-- The quiet-group auto-resolve sweep (errors-store.ts autoResolveQuietGroups) asks, per candidate
-- group, for the first release of the same app and environment seen after the group's last event.
-- The primary key (environment, app, release) cannot seek on first_seen, so each lookup walked
-- every release of the app (about 144,000 rows per sweep on QA).
CREATE INDEX IF NOT EXISTS idx_error_releases_first_seen ON error_releases (environment, app, first_seen);
