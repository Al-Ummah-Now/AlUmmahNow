# cost-monitor (`al-ummah-cost-monitor`)

Scheduled collector of platform analytics for the videos admin's Operations and Costs pages
(`docs/admin/LIVE_OPS.md` Part A; it is the collector of `docs/cost-monitoring/README.md`).

- **Crons → queue (COST-1):** the crons only plan jobs on `COST_JOBS_QUEUE`
  (`al-ummah-cost-jobs[-qa|-stage]`, created by `scripts/release/ensure-resources.ts`); the queue
  consumer runs them (`src/jobs.ts`). A failed job retries with backoff (1, 2, 4, 8, 16 min; 6
  attempts); the last failure, a refused key or a dead-lettered job (`al-ummah-cost-jobs-dlq*`) is
  flagged on the admin **Errors** page (key `cost-job:<job>:<day>`, **Run again** = admin-api
  builtin retry `cost-job`). Every job is an idempotent upsert.
  - `10 * * * *` → `hourly` (the last 3 hours with **one** Cloudflare GraphQL request: Workers, D1,
    R2, queues, KV, Durable Objects; rollup of today; thresholds), `containers` and `bunny` for today.
  - `30 3 * * *` → `daily` (discovery, yesterday's final rollup, 13-month retention), and
    `containers`/`bunny` for yesterday, `resend` for yesterday and today. `account` runs hourly for
    today and daily for yesterday.
- **Products beyond ops_daily** (`src/products.ts` → `cost_product_daily`): Containers from the
  billing dataset `containersUsageAdaptiveGroups` (our applications only, per env; the token needs
  **Containers Read** to list them). Each application's day goes into `container_usage_daily`
  (migration 0007): vCPU-s, memory GiB-s, disk GB-s and egress (`txBytes`) in the three billing
  regions. The daily pass backfills the month's earlier days. Bunny from
  `GET api.bunny.net/billing` (`ThisMonthCharges`: the day's row is the month so far minus the
  month's earlier rows); Resend emails per day from `GET api.resend.com/emails` (full-access key),
  priced from the plan chosen on the Costs page.
- **Keys (Costs → Connections):** the super admin sets a read-only Cloudflare token and optional
  Bunny/Resend keys in the videos admin. admin-api seals them (AES-256-GCM, key = HKDF of
  `COST_CREDENTIALS_KEY` if bound, else `INTERNAL_API_KEY`; provider as additional data;
  `packages/shared-types/src/cost-credentials.ts`) into `cost_credentials`; this worker opens them in
  memory per job. The admin's Cloudflare token wins; until one is set the bound `CF_ANALYTICS_TOKEN`
  is used. **With no token at all every job is skipped, nothing fails**, and the Costs page asks
  for one (`cost_settings` key `collector` records which token ran).
- **Scope:** the resources in `src/manifest.ts` plus every al-ummah resource **discovered** on the
  account (`src/discover.ts`: six GET listings, names matched by `isAlUmmahName`, stored in
  `ops_resources`, dropped after 7 days unseen), so Auth, CMS, www and new Workers, databases, KV
  namespaces, buckets, queues and DO namespaces are costed without a code change. Discovery runs
  daily and whenever the stored set is empty or over 26 h old; a failed listing (e.g. a token
  without list access) keeps the stored set and is recorded in the run's detail. Queries are
  filtered with `_in` (a kind with nothing to ask for sends a name that cannot exist, never an
  empty list), and rows of anything else are dropped in memory before a write. The account is
  shared with other projects.
- **Cost:** `src/pricing.ts` list prices per resource-day (`ops_daily.cost_usd`), KV reads/writes/
  storage and DO requests, duration (`gb_seconds`, 128 MB per active object) and storage units
  included. admin-api adds Bunny, transcoding and Workers AI for the configured monthly budget (`lib/opsCost.ts`).
- **Billed meters (COST-GAPS, migration 0006):** the same one GraphQL query also stores what the
  invoice bills on: Workers CPU as billed (`cpu_ms`, sum of CPU time), KV lists and deletes apart
  (`kv_lists`, `kv_deletes`; `writes` still includes them), Workers Logs events (`log_events`,
  estimated: requests × the Worker's Logs sampling rate × 1.7 events per request, calibrated on the
  2026-10-23 → 11-21 invoice) and requests of Workers with Logpush on (`logpush_requests`).
  Discovery reads each Worker's `logpush` and `observability` settings from the scripts listing
  (`ops_resources.logpush`, `logs_rate`); `LOGPUSH_WORKERS` in `src/manifest.ts` covers the base set.
  No extra API call. admin-api turns the month's totals into the **billed estimate** (allowances
  once per account and month, whole units: `packages/shared-types/src/cost-billing.ts`, reconciled
  to the cent against the invoice) for the budget, projection and alerts; `cost_usd` stays list price.
- **Every bill line (COST-CONTAINERS, migration 0007):** the same GraphQL query adds DO rows
  read/written and storage deletes, DO storage and SQL storage, and Images transformations
  (`rows_read`, `rows_written`, `deletes`, `sql_stored_bytes`, `image_transforms`). The `account`
  job reads `GET /accounts/{id}/billable/usage` into `cf_account_usage_daily` (the whole shared
  account, per bill metric and day), which needs **Account > Billing > Read**. Without it (401/403),
  or on an account Cloudflare does not serve that alpha endpoint to (404), the job is skipped, not
  failed (`cost_settings` key `account_usage`: `no_billing_read` or `unavailable`). See `docs/cost-monitoring/README.md`
  §2.2.3.
- **Accuracy (COSTS-ACCURACY, migration 0008):** the `ai` job reads Workers AI as Cloudflare measures it
  (GraphQL `aiInferenceAdaptiveGroups`, Neurons per UTC day and model, account-wide: inferences are not
  tagged per Worker) into `cf_ai_usage_daily`; admin-api uses it in place of our own list-price records
  (`REPORTS_DB ai_usage_daily`) for every day Cloudflare has. The `plans` job reads the account's
  subscriptions (Billing Read; rate plan ids only) into `cost_settings` `plans_detected`. Every source
  records per account and day in `cost_source_days` whether it was **measured**, **final** (read after the
  day closed: the daily pass) or **no access**, with the credential, the reason (no token, invalid, wrong
  account, missing permission) and the permission; the Costs page labels each figure from these rows.
  `CF_MOVED_FROM` (`<old account id>@<first day on the new one>`) sends the days before the account move
  (2026-12-05) to the old account with the `cloudflare_old` token from Costs → Connections; without it
  those days are recorded as no access to the old account. The daily passes re-read the month's no-access
  and pre-move days (at most 10 a run), so setting a token fills them in the next morning.
- **Fixed and other costs:** `cost_fixed_items` (migration 0006) is written only by admin-api
  (super admins on the Costs page, audited); the collector never reads it.
- **Deployments:** production collects production, stage and QA (`COLLECT_ENVS`), so the
  production admin can switch env; stage and QA collect only themselves. No route, no workers.dev.
- **Storage:** D1 `al-ummah-now-costs[-qa|-stage]` (`migrations/`), read by admin-api `/api/ops/*`
  (`COSTS_DB`). admin-api writes only `ops_thresholds` (super admins, audited) and
  `ops_cost_alerts` (the open spend alerts).
- **Alerts:** a crossed threshold becomes a needs-action item on the admin Errors page
  (key `ops:<rule>:<resource>`, source `ops`) and is resolved when the metric recovers.
- **Token fallback:** Secrets Store `media-cdn-api-token` (Account Analytics Read) as `CF_ANALYTICS_TOKEN`,
  used only until the super admin sets a read-only token on the Costs page. Keys are never logged.
- **Alerts and digest** live in admin-api (`lib/opsCost.ts` + `lib/cost-alert-mail.ts`): budget
  levels, projected overrun and spend spikes (thresholds editable on the Costs page) open Errors
  page items and email the admins who opted in; a weekly digest goes out on the chosen day and hour
  (New York time). Running cost of this worker: 25 cron invocations and about 80 queue
  messages a day, a few GraphQL/REST calls per hour; well under $0.10 a month.

```bash
pnpm --filter @al-ummah/cost-monitor test
```
