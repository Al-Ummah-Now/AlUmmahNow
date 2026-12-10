-- One active run per index rebuild (#2458 review B2). Expand-only.
--
-- The start functions read the active job and then insert a new one. Two admins pressing Rebuild at
-- once, or a press racing the weekly maintenance, could start two jobs on one index. Two jobs walk the
-- same cursor: one resets the other's pass, and a finishing pass can prune rows the other just wrote.
-- With this index the second insert fails, and the caller returns the run already going
-- (api-videos lib/admin/jobs.ts createExclusiveJob).
--
-- Rows already active twice on one index (only possible through that race) cannot be indexed: the
-- older ones are marked failed first, with the reason, and the newest run carries on. The filters use
-- idx_admin_jobs_status (outer) and idx_admin_jobs_target (inner), so this is not a table scan.
UPDATE admin_jobs
SET status = 'failed',
    last_error = 'Superseded: a newer run of this index was already active (search migration 0156)',
    finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    next_run_at = NULL
WHERE status IN ('queued', 'running', 'retrying')
  AND kind IN ('search.rebuild-ownership', 'search.rebuild-admin-lists', 'search.reconcile')
  AND EXISTS (
    SELECT 1 FROM admin_jobs AS newer
    WHERE newer.target_kind = admin_jobs.target_kind
      AND newer.target_id = admin_jobs.target_id
      AND newer.kind = admin_jobs.kind
      AND newer.status IN ('queued', 'running', 'retrying')
      AND (newer.created_at > admin_jobs.created_at OR (newer.created_at = admin_jobs.created_at AND newer.id > admin_jobs.id))
  );

CREATE UNIQUE INDEX IF NOT EXISTS ux_admin_jobs_one_active_rebuild
  ON admin_jobs (kind, target_kind, target_id)
  WHERE status IN ('queued', 'running', 'retrying')
    AND kind IN ('search.rebuild-ownership', 'search.rebuild-admin-lists', 'search.reconcile');
