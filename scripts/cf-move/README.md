# Move to a dedicated Cloudflare account

This directory contains the migration CLI and workflow. Use the [migration runbook](https://github.com/Al-Ummah-Now/AlUmmahNowWiki/blob/main/guides/cloudflare-account-move.md) for the owner and release procedures.

`pnpm cf-move <step> --env qa|stage|prod --dry-run` reads tracked Wrangler configuration files in four sibling clones and prints the selected resources and actions. Pass `--repos-dir` to select another parent directory.

Every live step runs in the **Cloudflare account move** workflow on GitHub-hosted runners. Private state (source snapshots, ID maps, the relay record and report, copy checkpoints, the cutover journal) lives in the private R2 bucket `al-ummah-now-cf-move-state` in the target account. Each job creates the bucket if needed, pulls the state under a lock (an object holding the run id and an expiry), runs, and pushes the changes back, also after a failure. Personal data the steps never read (Email Routing recipients, Access policies) is sealed with the ops-report key.

Credentials: `CF_MOVE_TARGET_API_TOKEN` and `CF_MOVE_TARGET_ACCOUNT_ID` for the target. Until the CI credential switch, `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are the source; the first state write records the source account and token id, and later runs read the account from state. `CF_MOVE_SOURCE_*` are optional overrides. R2 S3 keys are derived from short-lived minted tokens (key = token id, secret = SHA-256 of the value) and revoked when the step ends. The internal API key the freeze needs is used through a temporary proxy Worker bound to the Secrets Store entry, so no copy of it is needed.

| Step | Behavior |
| --- | --- |
| `inventory` | Scans configs, reads the source dashboard, saves the private snapshot to the state bucket and publishes a redacted summary with the discovery-issue classification. |
| `provision` | Creates or reuses target resources and writes the environment's ID map (also published as an artifact for committing). |
| `zones` | Creates the six target zones as pending, with no records, and writes the zone map. |
| `config-rewrite` | Runs locally: replaces every source ID in the four repos with its target ID from `id-maps/` and opens four held draft PRs with the local `gh`. |
| `secrets-relay` | Copies every Secrets Store value through temporary relay Workers and verifies HMAC digests name by name. |
| `data-copy` | Starts or resumes Super Slurper jobs (or copies byte for byte on the runner, failing a bucket after 10 s without progress) and verifies size and streamed SHA-256. `--final` adds every D1 database and selected KV after a freeze. Every D1 database is read row by row through the query API into a SQL file and imported with `wrangler d1 execute --file`. `wrangler d1 export` is not used: it refuses databases with virtual tables (the search DB's FTS5 index next to admin jobs, billing, tiers, channel access and the caption ledger), and it writes a long row as one statement, which the import refuses over 100 KB. The dump splits such rows and carries `sqlite_sequence`, so AUTOINCREMENT ids are never reused. Per-table row counts are compared, with FTS shadow tables left out. A failed import names only known error codes (`SQLITE_*`, `D1_*`), never Wrangler's text, which can quote row data. The drain log names each queue that still holds messages. KV keys that expire during the copy are left to expire. A value that reads as missing right after it was written is read again for about a minute before it fails the copy. |
| `dns-review` | Read-only (`--dry-run`): prints records, proxied flags, coverage, rulesets, the Page Rules inference and the open discovery issues. |
| `dns-prepare` | Applies reviewed DNS, rules and fallback origins to the pending zones. Needs every discovery issue resolved. |
| `freeze/drain` | QA only outside the cutover: maintenance, crons, queue drain, DLQ report, error ingest sealed, delivery pause and counter flush. A refill after the pause is logged, not fatal, only for queues whose jobs the target recovers from a copied record (`RECOVERED` in `requeue.ts`): admin-jobs and run-erase (re-queued by the cutover, see below), CMS image variants (the CMS variant sweep), CMS feed (rebuilt by the cutover), and account events in api-videos and Auth (their hourly sweeps). Any other queue that refills fails the freeze, because its message is the only record of the work or nothing re-sends it. Error ingest (admin-api `POST /internal/errors`) stays open under maintenance only for the DLQ report; the freeze then sets the flag to `sealed` (still a freeze for every write) and ingest answers 503 too, so no report lands in the errors queue after its last drain. A write refused by maintenance answers 503 with `X-Error-Expected: maintenance`, so it is never reported as an error. |
| `rehearsal` | QA only: empty the target D1 and KV copies (a failed rehearsal can leave them partly filled), freeze QA, final QA copy and verification, the admin-job re-queue list read from the copy (logged, nothing sent), then thaw QA and empty the target D1 and KV copies. |
| `cutover` | Checkpoints account-wide stages and pauses until the owner moves the six zones. |
| `retire` | Requires an exact confirmation and a verified cutover 30 days earlier. |

## Admin jobs re-queued after the copy

Admin jobs (`apps/api-videos/src/lib/admin/jobs.ts`) queue their own next delivery with a delay: a resumable step waits up to 12 hours, a failed attempt backs off. A delayed message is not in the queue backlog until it is due, so a drained queue can still hold some, and one that comes due while delivery is paused stays in the source account. Every such message belongs to an `admin_jobs` row that is not finished, so the row is the record (`requeue.ts`):

1. The freeze accepts a refill of `al-ummah-now-admin-jobs*` and `al-ummah-now-run-erase*` after the pause and logs the count.
2. `final-data-copy` records the unfinished jobs (`queued`, `retrying`, `running`) of the copied search DB in the private state, before any target Worker runs.
3. `resume-target` gives each recorded job one delivery on its target queue (run-erase for `user.erase-run`): its run id, the remaining wait from `next_run_at`, and `ifUnmovedSince` set to the copied `updated_at`. A job that finished or moved on since the copy is skipped; sent and skipped jobs are recorded, so a resumed cutover sends nothing twice.

A duplicate delivery is harmless: the consumer claims a job for an `ifUnmovedSince` delivery only while its row is unchanged, so one of two copies runs and the other is dropped, and every handler is idempotent when a step runs again (tests in `apps/api-videos/test/admin-jobs-requeue.spec.ts` and each handler's spec).

## Discovery issues

Only `dns-prepare` and the cutover preflight need zero open issues. Other steps refuse only on blocking issues (reads outside rulesets, page rules, Email Routing and Access). Email Routing rule reads resolve when the zone's Email Routing is off and no MX points at Cloudflare. Cloudflare-managed rulesets (catalog IDs that repeat across zones) resolve because their overrides are in the readable zone entrypoints. Anything else is resolved by a reviewed reason in `dns-review.json`.

`pnpm test:cf-move` runs offline unit tests with mocked API responses.

## Deployment hooks

`hooks.json` runs `hooks.ts <hook>` for each cutover hook, from this checkout with a minimal environment. The runner passes only `GH_TOKEN` (`CF_MOVE_GH_TOKEN`). The held config PRs are pinned by number and by the head config-rewrite pushed in the committed `id-maps/config-prs.json`; each is looked up with `gh pr view <n>` and must be `ops/dedicated-cloudflare-config` from Al-Ummah-Now itself (not a fork) at exactly that head. If a held PR is rebased, update the pin in a reviewed PR. Auth's config PR goes through `CF_MOVE_AUTH_CONFIG_PR` / `CF_MOVE_AUTH_CONFIG_HEAD` as before.

- `preflight`: each pinned config PR is open at its pinned head, mergeable, with green checks; no release is running.
- `merge-configs`: merges each at its pinned head (rebase, admin). The push to main deploys QA.
- `qa-deploy-e2e`: waits for each repo's QA deploy of the merge commit, then runs Release regressions against QA.
- `stage-deploy-e2e`: puts the normal release tag (`vYYYY.MM.DD`, US Eastern, `.2`… on repeats) on each merge commit and waits for the stage jobs.
- `production-release`: waits for each release run to finish production.
- `reconcile-target-integrations`, `verify-live`: every public hostname answers over TLS from Cloudflare; `verify-live` also waits for the post-release E2E run.
- `retire-r2-objects`: empties one non-evidence source bucket with S3 keys derived from the retire token and checks it is empty.

Every hook is idempotent and polls GitHub at most every five minutes.
