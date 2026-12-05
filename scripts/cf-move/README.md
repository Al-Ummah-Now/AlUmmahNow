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
| `data-copy` | Starts or resumes Super Slurper jobs (or copies byte for byte on the runner, failing a bucket after 10 s without progress, or 60 s while listing, where a list page R2 is retrying counts as progress) and verifies size and streamed SHA-256. `--final` adds every D1 database and selected KV after a freeze. Every D1 database is read row by row through the query API into a SQL file and imported with `wrangler d1 execute --file`. `wrangler d1 export` is not used: it refuses databases with virtual tables (the search DB's FTS5 index next to admin jobs, billing, tiers, channel access and the caption ledger), and it writes a long row as one statement, which the import refuses over 100 KB. The dump splits such rows and carries `sqlite_sequence`, so AUTOINCREMENT ids are never reused. Per-table row counts are compared, with FTS shadow tables left out. A failed import names only known error codes (`SQLITE_*`, `D1_*`), never Wrangler's text, which can quote row data. The drain log names each queue that still holds messages. KV keys that expire during the copy are left to expire. A value that reads as missing right after it was written is read again for about a minute before it fails the copy. `--defer-buckets a,b` (workflow input `defer_buckets`) leaves those buckets out of the pass, copy and verification both, and names them in the report: the production media buckets hold about 2 TB and are copied in the background by the side job `copy`. Evidence buckets cannot be deferred. A final pass refuses once the target takes writes, because it repairs and prunes the target from the source. The runner copy prints what it has to copy after the listings and one progress line a minute. |
| `dns-review` | Read-only (`--dry-run`): prints records, proxied flags, coverage, rulesets, the Page Rules inference and the open discovery issues. |
| `dns-prepare` | Applies reviewed DNS, rules and fallback origins to the target zones, pending or already active. Needs every discovery issue resolved. A SaaS fallback origin the target refuses is left out when the source zone has no custom hostnames. |
| `dns-interim` | Only when the registrar move happened before the cutover. `--interim status` creates DNS-only A and AAAA records for `status.alummahnow.net` in the target zone, carrying the addresses the source nameservers answer with; `all` does the same for every proxied source hostname; `remove` deletes them. Record ids go to `dns-interim.json` in the private state. The cutover deletes each environment's interim records right before the phase that deploys it. |
| `freeze/drain` | QA only outside the cutover unless `CF_MOVE_ALLOW_FREEZE` (workflow input `allow_freeze`) matches `<env>`; a final `data-copy` then needs that environment's `frozen.json`. With `CF_MOVE_SOURCE_INGRESS=closed` (input `source_ingress`, for a registrar move that already took the source zones off the edge) a hostname that no longer answers as the application passes the maintenance check, while one that still answers must match. The counter drain and the DLQ report reach the source Workers through the proxy Worker's service bindings, so they do not need the public hostnames. Steps: maintenance, disabling GitHub-scheduled workflows and cancelling active runs, crons, queue drain, DLQ report, error ingest sealed, delivery pause and counter flush. A refill after the pause (a delayed message that came due) is logged, not fatal: the queues stay paused and the cutover bridge sends every such message to the target (see below). The log line says when the target also rebuilds the work from a copied record (`RECOVERED` in `requeue.ts`: admin jobs, CMS variants, CMS feed, account events). Error ingest (admin-api `POST /internal/errors`) stays open under maintenance only for the DLQ report; the freeze then sets the flag to `sealed` (still a freeze for every write) and ingest answers 503 too, so no report lands in the errors queue after its last drain. A write refused by maintenance answers 503 with `X-Error-Expected: maintenance`, so it is never reported as an error. |
| `thaw` | QA only unless `CF_MOVE_ALLOW_FREEZE` matches `<env>`: requires `<env>/frozen.json`, `<env>/freezing.json`, or a `cutover.json` matching `<env>` (`prod` by default) and undoes `freeze/drain` on the source (resumes queue delivery, restores crons, turns off and verifies maintenance, then re-enables GitHub-scheduled workflows). Interrupted runs leave `<env>/freezing.json` (plus `qa/rehearsal-active.json` for QA) so `cleanup` thaws every marked environment automatically. |
| `go-live` | Brings one environment up in the target outside the cutover, one phase per run or several separated by commas (`--phase`, workflow input `phase`). Used for production after the registrar move happened early. `bootstrap-workers` creates every Worker the target lacks as a stub with no route and no binding (Workers bind each other in cycles, and the secret rotation needs the scripts to exist). `attach-domains` attaches each custom domain the source Workers of the environment hold to the same Worker in the target zone. `attach-domains` also asks Cloudflare to re-check a target zone that is still pending, tries every hostname, and fails at the end naming the ones a pending zone refused. `rotate-plain-secrets`, `enable-target-writes` and `bridge-source-queues` are the cutover phases of the same name; with `resume-target` they refuse to run without the verified final copy. `resume-target` restores crons, checks maintenance is off on every hostname that answers, and gives each unfinished admin job one delivery; it leaves the GitHub-scheduled workflows the freeze disabled off, because until the CI credentials point at the target they would act on the frozen source (`restore-workflows` turns them back on). `recreate-hostnames` restores R2 custom domains and event notifications, then checks SaaS once every zone is active. The real Workers are deployed by `.github/workflows/cf-move-deploy.yml` between `rotate-plain-secrets` and `enable-target-writes`. Each finished phase is appended to `<env>/go-live.json`. |
| side jobs | Not a step of this CLI: `.github/workflows/cf-move-side.yml` ("Cloudflare account move - side job") runs next to a long step, outside the move's queue. It uses the target account only, never takes the state lock and never writes the state. `peek` is read-only and prints what a running copy has reached: Super Slurper jobs, object counts per target bucket, D1 table counts and the target's Workers and custom domains (a running job's log cannot be read through the API). `stubs` (`APPLY stubs prod`) does what `go-live` `bootstrap-workers` and `attach-domains` do for production, from a copy of the state read without the lock, so the hostnames answer 503 with a valid certificate while the copy still runs. It refuses when interim DNS records exist. `queues` is read-only on the source account: backlog, consumers and paused state of the source queues whose name holds the given text (for a queue that joined the configs after the inventory, and so was never frozen or bridged). `copy` (`APPLY copy <bucket>`) copies a bucket the final copy deferred on several runners at once (`shards`, 16 by default): each runner lists both sides and copies the keys of its shard (a hash of the key) that the target lacks. It never overwrites a key the target holds, so it is safe after go-live, next to Super Slurper, and to repeat; a run that ends early is run again. With `stale_before` it also replaces a stale target copy older than that time, which can only be one of the move's own earlier copies. |
| first deploy | Not a step of this CLI: `.github/workflows/cf-move-deploy.yml` ("Cloudflare account move - first deploy") deploys production into the target with the `CF_MOVE_TARGET_*` credentials, for Auth, the videos apps, CMS and the sites in that order (`only` picks one). Each repository is built from the given ref, and `apply-config.ts` rewrites that checkout in place from the committed ID maps, so the held config PRs need not be merged first. `first-deploy.ts` deploys the release Workers outright with `wrangler deploy` in release order (the release's promote needs a version already serving). Nothing is smoke-tested or rolled back there. |
| `rehearsal` | QA only: empty the target D1 and KV copies (a failed rehearsal can leave them partly filled), check the cutover bridge on a pair of throwaway probe queues (three messages, one delayed 30 s, must reach the target probe queue unchanged; everything is removed after), freeze QA, final QA copy and verification, the admin-job re-queue list read from the copy (logged, nothing sent), then thaw QA and empty the target D1 and KV copies. |
| `cutover` | Checkpoints account-wide stages and pauses until the owner moves the six zones. |
| `retire` | Requires an exact confirmation, a verified cutover 30 days earlier and a drained cutover bridge (13 h old, every bridged source queue empty). Removes the bridge Worker and revokes its target token last. |

## Cutover bridge: no queued work is lost

Many consumers delay their own next delivery (admin jobs up to 12 h, push and analytics-flush retries, caption budget
waits, yt-import steps, Auth audit events and moderation actions, CMS AI and variants, contact mail, status deliveries).
Cloudflare's queue backlog count leaves delayed messages out, so the freeze cannot wait until a queue is truly empty,
and for some of them (Auth audit events, erasure and notification messages, push retries, processing-check bunny
deletes, backfill page chains, rendition retire) the message is the only record of the work.

So the old account's queues keep being consumed until they have drained to the new account (`bridge.ts`):

1. The freeze leaves them paused; nothing is consumed on the source after the copy.
2. Phase `bridge-source-queues` (after `resume-target`) deploys the Worker `al-ummah-now-cf-move-bridge-<env>` in the
   source account (no public URL, no logs) with a target token minted for Queues Write only, makes it the consumer of
   every source work queue (keeping each queue's dead-letter queue) and resumes delivery. Each message, delayed ones as
   they come due, goes unchanged to the same queue in the target through the Queues REST API, and is acknowledged only
   once the target accepted it; a failure retries every 5 minutes for about 8 hours, then lands in the source
   dead-letter queue. The record `bridge/<env>.json` in the state lets a resumed cutover run the phase again.
3. `retire` refuses to delete anything until the bridge is 13 h old (longer than the longest delay) and every bridged
   queue is empty, then deletes the bridge Worker and revokes its token.

This also covers work whose row exists but which nothing re-sends (contact mail, status deliveries, Auth moderation
requests and actions, yt-import steps, CMS AI, caption jobs, social deliveries, playlist adds): their pending message
is forwarded, so no extra row re-sender is needed. Duplicates are harmless because every consumer is idempotent.

During maintenance write-freeze, Auth also uses `MODERATION_QUEUE` (`moderation-actions*`) as the durable deferral queue for:
- in-flight moderation and signing-key rotation messages (re-sent with a 900 s delay and acked so the 6-retry budget cannot dead-letter them before the bridge),
- refused Auth revocations (`revokeUser`, `revokeScope`, `endAllSessions`, `endOneSession`), and
- front-channel / single sign-out revocations from `web` and `admin-web` (`POST /token/revoke/defer`).

Deferred sign-out messages temporarily carry raw `subject:secret` refresh tokens in `moderation-actions*` during the freeze/cutover because OpenAuth's `refreshKey()` indexes storage by the raw token rather than a hash (never logged). If `/token/revoke/defer` fails or is unreachable during maintenance, `web` and `admin-web` logout routes return HTTP `503` (`Retry-After: 120`) and leave cookies untouched so the sign-out is retried rather than silently dropping revocation.

Because `freeze()` pauses delivery on `moderation-actions*` and `bridge-source-queues` forwards every queued message after `resume-target`, those revocations are applied to the target account without mutating source KV or D1 during the copy.

GET requests that write during the freeze (Auth moderation request sync, yt-import `readImport` → yt-close, the
channel comments index) write two kinds of things. Their messages land in the paused source queues and are forwarded
by the bridge. Their D1 writes are throttle or claim markers (`sync_requested_at`, `channel_comments_index_state`):
one made after the copy is simply missing on the target, which then syncs or re-claims on the next request (the
5-minute moderation sync cron, the hourly yt-close sweep, the 30-minute index re-claim).

## Admin jobs re-queued after the copy

Admin jobs (`apps/api-videos/src/lib/admin/jobs.ts`) queue their own next delivery with a delay: a resumable step waits up to 12 hours, a failed attempt backs off. A delayed message is not in the queue backlog until it is due, so a drained queue can still hold some, and one that comes due while delivery is paused stays in the source account. Every such message belongs to an `admin_jobs` row that is not finished, so the row is the record (`requeue.ts`):

1. The freeze logs a refill of `al-ummah-now-admin-jobs*` and `al-ummah-now-run-erase*` after the pause (the bridge forwards those messages too; the re-queue below does not depend on it).
2. `final-data-copy` records the unfinished jobs (`queued`, `retrying`, `running`) of the copied search DB in the private state, before any target Worker runs.
3. `resume-target` gives each recorded job one delivery on its target queue (run-erase for `user.erase-run`): its run id, the remaining wait from `next_run_at`, and `ifUnmovedSince` set to the copied `updated_at`. A job that finished or moved on since the copy is skipped; sent and skipped jobs are recorded, so a resumed cutover sends nothing twice.

A duplicate delivery is harmless: the consumer claims a job for an `ifUnmovedSince` delivery only while its row is unchanged, so one of two copies runs and the other is dropped, and every handler is idempotent when a step runs again (tests in `apps/api-videos/test/admin-jobs-requeue.spec.ts` and each handler's spec).

## Discovery issues

Only `dns-prepare` and the cutover preflight need zero open issues. Other steps refuse only on blocking issues (reads outside rulesets, page rules, Email Routing and Access). Email Routing rule reads resolve when the zone's Email Routing is off and no MX points at Cloudflare. Cloudflare-managed rulesets (catalog IDs that repeat across zones) resolve because their overrides are in the readable zone entrypoints. Anything else is resolved by a reviewed reason in `dns-review.json`.

`pnpm test:cf-move` runs offline unit tests with mocked API responses.

## Deployment hooks

`hooks.json` runs `hooks.ts <hook>` for each cutover hook, from this checkout with a minimal environment. For `freeze` / `thaw` / `cleanup`, `.github/workflows/cf-move.yml` scopes `actions: write` (with `contents: read`) to its `run` job and passes `CF_MOVE_GH_TOKEN` when configured or the workflow's built-in `github.token` otherwise so `AlUmmahNow`'s own scheduled workflows can be disabled, cancelled, and re-enabled with no personal token required. Cross-repo scheduled workflows (`AlUmmahNowAuth` `.github/workflows/secrets-check.yml` and `AlUmmahNowUI` `.github/workflows/dev-registry.yml`) check the target environment's public `/public/maintenance` flag and skip cleanly while maintenance is active, so cross-repo `actions: write` is unnecessary. When `CF_MOVE_GH_TOKEN` is configured, it is still used for `hooks.ts` held-PR/release operations and `rotate-plain-secrets` at cutover. The held config PRs are pinned by number and by the head config-rewrite pushed in the committed `id-maps/config-prs.json`; each is looked up with `gh pr view <n>` and must be `ops/dedicated-cloudflare-config` from Al-Ummah-Now itself (not a fork) at exactly that head. If a held PR is rebased, update the pin in a reviewed PR. Auth's config PR goes through `CF_MOVE_AUTH_CONFIG_PR` / `CF_MOVE_AUTH_CONFIG_HEAD` as before.

- `preflight`: each pinned config PR is open at its pinned head, mergeable, with green checks; no release is running.
- `merge-configs`: merges each at its pinned head (rebase, admin). The push to main deploys QA.
- `qa-deploy-e2e`: waits for each repo's QA deploy of the merge commit, then runs Release regressions against QA.
- `stage-deploy-e2e`: puts the normal release tag (`vYYYY.MM.DD`, US Eastern, `.2`… on repeats) on each merge commit and waits for the stage jobs.
- `production-release`: waits for each release run to finish production.
- `reconcile-target-integrations`, `verify-live`: every public hostname answers over TLS from Cloudflare; `verify-live` also waits for the post-release E2E run.
- `retire-r2-objects`: empties one non-evidence source bucket with S3 keys derived from the retire token and checks it is empty.

Every hook is idempotent and polls GitHub at most every five minutes.
