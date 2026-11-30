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
| `data-copy` | Starts or resumes Super Slurper jobs (or copies byte for byte on the runner, failing a bucket after 10 s without progress) and verifies size and streamed SHA-256. `--final` adds non-FTS D1 and selected KV after a freeze. |
| `dns-review` | Read-only (`--dry-run`): prints records, proxied flags, coverage, rulesets, the Page Rules inference and the open discovery issues. |
| `dns-prepare` | Applies reviewed DNS, rules and fallback origins to the pending zones. Needs every discovery issue resolved. |
| `freeze/drain` | QA only outside the cutover: maintenance, crons, queue drain, DLQ report, delivery pause and counter flush. |
| `rehearsal` | QA only: freeze QA, final QA copy and verification, then thaw QA and empty the target D1 and KV copies. |
| `cutover` | Checkpoints account-wide stages and pauses until the owner moves the six zones. |
| `retire` | Requires an exact confirmation and a verified cutover 30 days earlier. |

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
