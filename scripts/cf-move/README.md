# Move to a dedicated Cloudflare account

This directory contains the migration CLI and workflow. Use the [migration runbook](https://github.com/Al-Ummah-Now/AlUmmahNowWiki/blob/main/guides/cloudflare-account-move.md) for the owner and release procedures.

`pnpm cf-move <step> --env qa|stage|prod --dry-run` reads tracked Wrangler configuration files in four sibling clones and prints the selected resources and actions. Pass `--repos-dir` to select another parent directory. The default local `inventory` writes the config manifest and checklist under `.cf-move/<env>/`. The GitHub workflow adds source dashboard inventory and keeps raw snapshots on its protected runner.

| Step | Behavior |
| --- | --- |
| `inventory` | Scans configs and optionally takes read-only source dashboard snapshots. |
| `provision` | Creates or reuses target resources and writes the environment's ID map. |
| `config-rewrite` | Uses the three maps and target zone IDs to write four held config PRs. |
| `secrets-relay` | Seeds target secrets from a protected bundle of authoritative values. `--store-only` seeds bound store values before Workers exist. |
| `data-copy` | Starts or resumes R2 jobs. `--rclone` selects the fallback. `--final` adds non-FTS D1 and selected KV after freeze. |
| `dns-prepare` | Creates pending zones and applies reviewed DNS, rules and fallback origins. |
| `freeze/drain` | Uses maintenance hooks, clears crons, drains queues, records DLQs and pauses deliveries. |
| `cutover` | Checkpoints account-wide stages and pauses until the owner moves the six zones. |
| `retire` | Requires an exact confirmation and a verified cutover 30 days earlier. Evidence buckets and the shared store are preserved. |

`config-rewrite`, `dns-prepare` and `cutover` use `--env prod` and process the three environments. Live steps use GitHub Actions. Mutations require the protected environment and explicit confirmation. The migration workflow needs to exist on the default branch before GitHub accepts workflow dispatches.

## Readiness

The cutover depends on tested deployment hooks, suitable account tokens, a permission-complete source inventory, owner-supplied secret values, and a rehearsal against a disposable account. See the runbook for the hook contracts. `pnpm test:cf-move` runs offline unit tests with mocked API responses.
