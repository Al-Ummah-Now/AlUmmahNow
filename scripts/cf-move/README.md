# Move to a dedicated Cloudflare account

This directory contains the migration CLI and workflow. Use the [migration runbook](https://github.com/Al-Ummah-Now/AlUmmahNowWiki/blob/main/guides/cloudflare-account-move.md) for the owner and release procedures.

`pnpm cf-move <step> --env qa|stage|prod --dry-run` reads tracked Wrangler configuration files in four sibling clones and prints the selected resources and actions. Pass `--repos-dir` to select another parent directory. The default local `inventory` writes the config manifest and checklist under `.cf-move/<env>/`. The GitHub workflow adds source dashboard inventory and keeps raw snapshots on its protected runner.

| Step | Behavior |
| --- | --- |
| `inventory` | Scans configs and optionally takes read-only source dashboard snapshots. |
| `provision` | Creates or reuses target resources and writes the environment's ID map. |
| `config-rewrite` | Uses the three maps and target zone IDs to write four held config PRs. |
| `secrets-relay` | Copies every Secrets Store value through temporary relay Workers and verifies HMAC digests name by name. Plain Worker secrets are generated afresh during cutover. |
| `data-copy` | Starts or resumes R2 jobs. `--rclone` selects the fallback. `--final` adds non-FTS D1 and selected KV after freeze. |
| `dns-prepare` | Creates pending zones and applies reviewed DNS, rules and fallback origins. |
| `freeze/drain` | Uses maintenance hooks, clears crons, drains queues, records DLQs and pauses deliveries. |
| `cutover` | Checkpoints account-wide stages and pauses until the owner moves the six zones. |
| `retire` | Requires an exact confirmation and a verified cutover 30 days earlier. Evidence buckets and the shared store are preserved. |

`config-rewrite`, `dns-prepare` and `cutover` use `--env prod` and process the three environments. Live steps use GitHub Actions. Mutations require the protected environment and explicit confirmation. The migration workflow needs to exist on the default branch before GitHub accepts workflow dispatches.

## Secrets Store relay

Cloudflare's API never returns stored values, so `relay.ts` deploys `relay-worker.mjs` twice per run. The source copy binds every name in the source store and writes each value to the target store with the Secrets Store API, creating or updating it. It writes with a token minted for the run: account-owned, Secrets Store writes on the target only, 2-hour expiry, checked with the verify call and its policies, and revoked when the step ends. There is no fallback to the migration token, which needs Account API Tokens Edit to mint it. The target copy binds the copies. Both return only names, statuses and HMAC-SHA256 digests keyed with a per-run key, and the CLI compares them. It writes `secrets-relay/report.json` with names, statuses and match booleans, without digests, and deletes both Workers, also on failure. A rerun skips names that the previous report verified. Cutover preflight requires the report to show every store name matched.

## Readiness

The cutover depends on tested deployment hooks, suitable account tokens, a permission-complete source inventory, owner-supplied secret values, and a rehearsal against a disposable account. See the runbook for the hook contracts. `pnpm test:cf-move` runs offline unit tests with mocked API responses.
