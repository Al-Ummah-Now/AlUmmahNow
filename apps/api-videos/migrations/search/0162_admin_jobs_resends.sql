-- How often the stalled-job watchdog sent the job's current step again (api-videos lib/admin/jobs.ts sweepStalledJobs).
-- Back to 0 when a step finishes or an admin retries the job; past MAX_STALLED_RESENDS the job is stopped as failed.
-- Expand-only.
ALTER TABLE admin_jobs ADD COLUMN resends INTEGER NOT NULL DEFAULT 0;
