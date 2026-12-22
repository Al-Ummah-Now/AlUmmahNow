# Admin soft delete (Recently deleted, 30-day cleanup)

Owner rule (2026-11-10): every delete made in the videos admin is a soft delete. The item is
hidden at once and stays restorable for 30 days. After that, a scheduled cleanup deletes it
permanently. An admin may "Delete permanently now", which only queues the item for the next
cleanup run. The cleanup is the one path that hard-deletes admin content.

| Step | What happens | Where |
|---|---|---|
| Delete | The item is flagged (`isDeleted` plus an `admin:deleted` / `deleted-channel:<id>` / `deleted-user:<id>` hold, or `status: 'deleted'` for posts) and a row goes into `admin_deletions` (deleted_at, deleted_by, reason). Public reads, admin lists, search and the ownership index drop it. Nothing is removed from R2, Bunny or the indexes. | api-videos `lib/admin/service.ts` |
| Restore | Admin only (`content:delete`, plus `users:manage` for user data), in-app confirm dialog, audited. The flag and hold are lifted and the row is removed. Refused (409 `purge_in_progress`) once the cleanup has started the purge. | `POST /api/content/deletions/:kind/:id/restore` |
| Recently deleted | `/deleted` in admin-web, per area (`?kind=`), showing who, when, the reason, the days left or "Queued for permanent deletion", and the last cleanup run. | admin-web `app/(protected)/deleted` |
| Delete permanently now | `content:purge` (admin, super admin). In-app dialog: type the item id to confirm. Audited as `purge-request`. Sets `purge_requested_at/by`; still restorable until the next cleanup run. | `POST /api/content/deletions/:kind/:id/purge` |
| Cleanup | The `retention.purge-deleted` admin job (api-videos `runRetentionPurgeJob`), started by admin-api's restorable purge run: hourly, or at once with a super admin's **Purge now** (Platform settings → Retention, live progress; see [Retention purges](#retention-purges)). Picks rows that are 30 days old, queued, or purging (at most 50 per run). Comments, playlists and posts are erased inline. Videos, channels and users go through their admin job (`video.purge`, `channel.purge`, `user.delete-data`: R2, Bunny Stream, search and ownership indexes, notifications, handle). The row is marked purged when the job succeeds. A failed job is retried on the next run (`attempts`, `last_error`). It logs `[DeletionCleanup] Run finished` with `metric: admin_deletions_cleanup` and stores the run summary in `search_meta`. | api-videos `lib/admin/deletions.ts` |

Every purge step is idempotent: an item that is already gone counts as done, and a restored
item is skipped. The purge jobs check that the item is still deleted before they erase it.

Admin-api-owned items (contact messages, theme packages, creator tiers) follow the same rule
and are covered separately.

## Retention purges

Every scheduled purge of data past its window has a record, a manual trigger and live progress
(Platform settings → Retention → Purge now, #1432). admin-api owns the run (`retention_purge_runs`,
migration 0065; `lib/retention-purge.ts`):

| Purge | Schedule | Steps, in order |
|---|---|---|
| `restorable` | admin-api hourly tick | contact messages, themes, creator tiers, revoked invites (admin-api `runTrashCleanup`), status incidents and webhooks (`STATUS_DB`, the same SQL as the status Worker's daily prune), revoked scholar sites (90 days redirecting to the channel, then the trash with their addresses released, then deleted; `lib/sites/lifecycle.ts`), then the videos side: the `retention.purge-deleted` admin job (admin and creator deletes, Islamic seasons) on the Jobs page, which the run waits for |
| `errors` | admin-api daily cron `17 3 * * *` | diagnostic bundles, error events/samples/references/hourly counts, source maps |

- **One run per purge.** The schedule and **Purge now** make the same run; a unique index on open runs
  means a second start (either way) returns the run already queued or running. Each step deletes only
  what is due now, so running one again is safe.
- **Progress.** The run saves after each step: status (queued, running, done, failed), step N of M, the
  step at work and each step's count. The card polls every 2 s while a run is open.
- **Failures.** A step that throws is recorded with its reason and the later steps still run; the run ends
  failed with every reason. Items a step could not delete count as a failure.
- **Resume.** A manual run advances after the response (`waitUntil`, 20 s budget). The 5-minute cron
  advances any open run that has not moved for 2 minutes, and the card's polling moves on a run waiting on
  the videos job.
- **One advancer at a time.** An advancer claims a run in one statement, and only when nobody is working
  on it: queued, quiet for 2 minutes, or waiting on the videos job with no read of it in flight. Claiming a
  waiting run marks the read (`steps.content.checking`) until the next save, so a slow read is only taken
  over after 2 quiet minutes (by the card's polling or the cron). Every later save is fenced on the `updated_at` it wrote last; an advancer
  whose run was taken over stops at its next save. The schedule and Purge now leave a run that is being
  worked on to its advancer, and the crons judge and advance on the time they were given, never behind the
  Worker's clock (a late tick, or one run by hand for its hour, still claims and resumes runs).
- **The videos job.** Its id comes from the run id, so a start repeated for one run is one job. A transient
  error reading it (5xx, 429, network) counts as still waiting. A job that has not moved, or could not be
  read, for 45 minutes fails the step (`job_stuck`). A job read as stuck is cancelled (best effort) only
  while it has not moved since (`ifUpdatedBefore`); one that could not be read is not cancelled. A new run
  never reuses an unfinished job older than that: api-videos cancels it, fenced on the `updated_at` it
  listed, and starts the run's own job. As a safety net,
  the api-videos hourly cron purges directly when no deletion cleanup ran for 3 hours and no purge job
  moved within 45 minutes. It then reports `cron:deletion-safety-net` on the Errors page.
- **One cleanup pass at a time.** The job and the safety net hold a lease (`search_meta`
  `admin_deletions:lease`, taken by one conditional upsert, renewed before each row, given back after,
  expires 15 minutes after its last renewal). A job that finds it held runs again a minute later; the safety
  net skips that hour; a pass that lost it stops. Each row is claimed before its purge in one
  compare-and-set on `purge_started_at`: a first start only while it is empty, a retry by moving it to a
  strictly newer time. Its later writes are fenced on that start (and the job id only while empty), so a
  creator's "Delete permanently now" and a pass never purge one item twice.
- **Failure codes.** Each failed step has a code (`step_error`, `status_unavailable`, `job_failed`,
  `job_gone`, `job_cancelled`, `job_stuck`, `not_deleted`) that the card words in en and ar, alongside the
  counts it removed and could not remove. The raw error and the job id go only to roles with `ops:read`;
  moderators get the codes.
- **Who.** Every admin sees the runs; only super admins (`ops:manage`) get **Purge now**. It asks first in
  an in-app danger dialog, then for a passkey (step-up, `POST /api/retention/purges/:purge`). Each manual
  start is audited (`platform:retention-purge` in the settings audit log). Only super admins may retry or
  cancel the `retention.purge-deleted` job (`SUPER_ADMIN_ACTION_JOB_KINDS`): the Jobs page, and the Errors
  page, where its item has no Retry and admin-api asks `ops:manage` for one. Finished runs are kept 30 days.
