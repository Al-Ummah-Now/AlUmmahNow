# The admin guide: help synced from the wiki

Wiki: AlUmmahNowWiki `epics/AUN-ADMIN-HELP-admin-setting-help.md` ("The full admin guide", stories AH-20 to AH-27) and `epics/decisions.md` (AH-D3 to AH-D8, 2026-12-09).

The videos admin's help is written in only one place: the wiki's `help/videos-admin/{en,ar}/` folders. You can't edit it in the admin and there's no override. To fix help text, open a wiki pull request. A merged change shows on QA, stage and production within 15 minutes, without a release.

## How a wiki change reaches the admin

1. **The wiki builds help-dist.** On every push to the wiki's `main`, `.github/workflows/help.yml` checks the help and runs `scripts/help/build.mjs`. The build publishes the result to the wiki's public `help-dist` branch. Per app, that is:
   - `manifest.json`: the wiki commit, each bundle's SHA-256 and size, the pictures, and every help id.
   - `bundle.en.json` and `bundle.ar.json`.
   - `pictures/*.webp`.
2. **api-videos checks every 5 minutes.** It does this on the live-sweep cron: every fifth minute in production, every tick on QA and stage. `checkHelpWiki` in `apps/api-videos/src/lib/help/sync.ts` asks GitHub's API which commit the `help-dist` branch is at. The request is conditional, using the ETag kept in `status.json`, so an answer of 304 costs nothing. When that commit changed, it reads the manifest at that commit. If the wiki's commit isn't the one this environment shows, it queues a `help.sync` admin job.
   - The reads need no token, because the wiki is public. Each one has a User-Agent, never comes from a cache (`cache: 'no-store'`) and gives up after 15 seconds.
   - Every file is read at the `help-dist` commit (`raw.githubusercontent.com/<repo>/<commit>/…`). A commit's files never change, so one run never mixes two builds.
   - When GitHub's API doesn't answer (a rate limit, an outage), the branch is read instead. GitHub caches the branch's files for up to 5 minutes, which still fits within the 15 minutes.
   - Only a full 40-character commit SHA is written to `status.json`.
3. **The `help.sync` job runs in five steps**, one queue delivery each. Progress is the job's `result` (`AdminHelpSyncProgress`), which shows the steps, the commits and a short log.
   - **One run at a time.** The row `help-sync:lease` in `search_meta` (SEARCH_DB, read by its primary key) names the run at work. `startHelpSync` takes it atomically before it creates the job, so two Sync nows at once queue one run. Each step renews it; a run that ends frees it.
   - A run that finds another run at work waits a minute and asks again; it is never marked done without syncing.
   - The lease is taken over from a run that ended, and from a start whose job never appeared after 60 seconds. A start still creating its job is left alone. Any other lease lapses after 15 minutes.
   - A run frees the lease when it ends. It is also freed when the run is cancelled, when the queue refuses it, and when the queue gives up on it (`onHelpSyncFailed`).
   - A run mid-way holds its own lease. One that had to take it (cancelled and retried) reads the wiki again from the manifest.
   - The switch confirms the lease right before it writes `current.json`. It renews it again before the clean-up and before closing the Errors item. A run that lost it leaves those to the run that holds it.

| Step | What it does |
|------|--------------|
| manifest | Reads and checks the manifest. The run ends here when this environment already shows that commit, unless an admin pressed Sync now. |
| download | Downloads both bundles and checks each one against the manifest's SHA-256. |
| check | Checks the format, that English and Arabic have the same pages and ids, and that every help id the admin code uses is present. |
| pictures | Copies the pictures this environment doesn't have yet, 20 per delivery. |
| switch | Checks that both bundles are in storage as the manifest says. Then it writes `current.json`, only over the pointer it just read (an R2 conditional put). It never replaces a copy another run switched to after this run read the manifest. Keeps this copy and the previous one, and deletes older copies and their pictures. |

4. **admin-api serves the copy** at `/api/help` (`apps/admin-api/src/routers/help.router.ts`). admin-web reads it and falls back to the help built into `packages/admin-help` until the first sync.

## When something goes wrong

The admin always keeps showing its last good copy.

- **A copy fails its check.** Examples: an id the admin uses is missing, the languages don't match, or the format is unknown. The run stops at once without retries, because retrying can't fix the wiki's content. It raises an Errors page item, "The admin guide from the wiki failed its check", with Sync now.
- **The wiki is public input.** Anyone can open a wiki pull request, so everything read from it is checked before it is stored or shown. The check never throws, whatever the input.
  - Sizes: the manifest at most 1 MB, a bundle 8 MB, a picture 2 MB. Each file is read as a stream and given up on once it is over its cap.
  - The manifest: at most 2000 pictures, each named like the build names them with a 16-hex hash; each bundle's file is `bundle.<locale>.json`.
  - Pages: the text tree has only the node types the wiki writes, nested at most 32 deep. Links go only to https pages or paths on this admin. A page's route, its areas' routes and its pictures' routes are paths on this admin; its wiki path is a help page of this app and language. The last update's SHA and pull request are well formed, and aliases and badges are lists.
  - Pictures: the bytes must match the manifest's hash and be WebP (`RIFF … WEBP`). admin-api serves them with `X-Content-Type-Options: nosniff`.
- **Files from two builds, or storage changed under the run.** This covers a bundle that doesn't match its manifest (only when the branch was read), a copy removed meanwhile, or `current.json` written while this run switched. The run starts again from the manifest a minute later, with every step reset, up to 10 times. The count goes with the run through every step.
- **The wiki can't be read.** The queue retries the step with backoff. On the last attempt the run ends itself. It raises the Errors item "The admin guide could not be synced from the wiki" with Sync now, frees the lease, and saves its params as the manifest step (forced), so its Retry on Jobs reads the wiki again. The scheduled check queues a run after 3 failed checks in a row, so a wiki that stays unreachable gets flagged.
- **A run failed on the same wiki commit in the last 30 minutes.** The scheduled check doesn't queue another one. A new commit is tried at once, and Sync now always can.
- **The Errors item closes itself** when a run switches to a copy, or a run finds this environment already shows the wiki's commit. The scheduled check closes it too when it finds nothing new after failed checks, or after a failed run (a Sync now of the commit shown). It posts under the cron's `ctx.waitUntil`, so the post isn't cut off when the cron ends.
- **Failure messages** are cut to 2000 characters before they reach the job's record, and a check stops collecting problems after 20.
- **Sync now on the Errors page** calls `POST /internal/help/sync`. It is on admin-api's retry allowlist (`SERVICE_RETRIES` in `apps/admin-api/src/lib/errors-actions.ts`) and needs `help:sync` on top of `errors:manage`, as on Help status.

## Storage (global_settings bucket of each environment)

| Key | What |
|-----|------|
| `help/videos-admin/current.json` | The copy shown (`AdminHelpPointer`): commit, dates, bundles' keys and hashes, pictures, previous copy |
| `help/videos-admin/status.json` | The last scheduled check (`AdminHelpCheckStatus`): time, the help-dist commit and its ETag, the manifest's ETag (when the branch was read), result, error, failures in a row |
| `help/videos-admin/copies/<commit>/` | `manifest.json`, `bundle.en.json`, `bundle.ar.json` of a copy (current and previous only) |
| `help/videos-admin/pictures/<hash16>.webp` | Pictures by content hash, shared by copies |

The shapes and keys are in `packages/shared-types/src/admin-help.ts`.

## Endpoints

api-videos (internal, `X-API-Key`):

- `GET /internal/help/status`
- `POST /internal/help/sync` (also the Errors page's Sync now)

admin-api:

| Route | Who | What |
|-------|-----|------|
| `GET /api/help/copy` | every admin role | The copy shown, or null before the first sync (`private, no-cache`) |
| `GET /api/help/bundle/:locale` | every admin role | The guide in `en` or `ar`. The ETag is its SHA-256. A request that already has it gets 304, compared weakly (`W/` tags, lists and `*` match) |
| `GET /api/help/pictures/:hash` | every admin role | A picture (webp, immutable, `nosniff`) |
| `GET /api/help/sync` | every admin role | Help status: the copy, the last check, recent runs, `canSync` (`private, no-store`) |
| `POST /api/help/sync` | `help:sync` (admins, super admins) | Sync now, audited as `content:help:sync` (`private, no-store`) |

## Help ids the admin uses

`pnpm check:admin-help` collects every help id the admin code names: `<HelpTip id>`, `helpId=`, `data-help=`, and links into the guide. It requires two generated files to be up to date:

- `packages/admin-help/used-ids.json`. The wiki's help check reads this from `main`, so a wiki change can't remove an id the admin still shows.
- `packages/shared-types/src/admin-help-ids.ts`. The sync job's check uses this.

After adding a tip, run `pnpm check:admin-help --write` and commit both files. A new id has to exist in the wiki before the sync accepts a copy, so merge the wiki pull request that adds it first.

## Local stack and tests

- Set `HELP_DIST_URL` on api-videos to read help-dist from somewhere else, such as a local folder served over HTTP. Run `node scripts/help/build.mjs --out <dir> --no-history` in the wiki to make one.
- Tests:
  - `apps/api-videos/test/help-sync.spec.ts`: the job through the real admin-jobs consumer, with GitHub mocked.
  - `apps/admin-api/test/help.test.ts`: the router.
  - `packages/shared-types/test/admin-help.test.ts`: the checks.
