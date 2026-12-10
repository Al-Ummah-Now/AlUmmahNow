# The admin guide: help synced from the wiki

Wiki: AlUmmahNowWiki `epics/AUN-ADMIN-HELP-admin-setting-help.md` ("The full admin guide", stories AH-20 to AH-27) and `epics/decisions.md` (AH-D3 to AH-D8, 2026-12-09).

The videos admin's help is written in only one place: the wiki's `help/videos-admin/{en,ar}/` folders. You can't edit it in the admin and there's no override. To fix help text, open a wiki pull request. A merged change shows on QA, stage and production within 15 minutes, without a release.

## How a wiki change reaches the admin

1. **The wiki builds help-dist.** On every push to the wiki's `main`, `.github/workflows/help.yml` checks the help and runs `scripts/help/build.mjs`. The build publishes the result to the wiki's public `help-dist` branch. Per app, that is:
   - `manifest.json`: the wiki commit, each bundle's SHA-256 and size, the pictures, and every help id.
   - `bundle.en.json` and `bundle.ar.json`.
   - `pictures/*.webp`.
2. **api-videos checks every 5 minutes.** It does this on the live-sweep cron: every fifth minute in production, every tick on QA and stage. `checkHelpWiki` in `apps/api-videos/src/lib/help/sync.ts` makes one conditional GET of the manifest, using the ETag kept in `status.json`. If the wiki's commit isn't the one this environment shows, it queues a `help.sync` admin job.
   - The read needs no token, because the wiki is public.
   - Cloudflare's cache is bypassed. GitHub's own cache can be up to 5 minutes old, and that fits within the 15 minutes.
3. **The `help.sync` job runs in five steps**, one queue delivery each. Progress is the job's `result` (`AdminHelpSyncProgress`), which shows the steps, the commits and a short log.

| Step | What it does |
|------|--------------|
| manifest | Reads and checks the manifest. The run ends here when this environment already shows that commit, unless an admin pressed Sync now. |
| download | Downloads both bundles and checks each one against the manifest's SHA-256. |
| check | Checks the format, that English and Arabic have the same pages and ids, and that every help id the admin code uses is present. |
| pictures | Copies the pictures this environment doesn't have yet, 20 per delivery. |
| switch | Writes `current.json`. Keeps this copy and the previous one, and deletes older copies and their pictures. |

4. **admin-api serves the copy** at `/api/help` (`apps/admin-api/src/routers/help.router.ts`). admin-web reads it and falls back to the help built into `packages/admin-help` until the first sync.

## When something goes wrong

The admin always keeps showing its last good copy.

- **A copy fails its check.** Examples: an id the admin uses is missing, the languages don't match, or the format is unknown. The run stops at once without retries, because retrying can't fix the wiki's content. It raises an Errors page item, "The admin guide from the wiki failed its check", with Sync now.
- **GitHub's cache mixes two builds** (a bundle that doesn't match its manifest). The run starts again from the manifest a minute later, up to 10 times.
- **The wiki can't be read.** The queue retries the run with backoff. If it gives up, it raises the Errors item "The admin guide could not be synced from the wiki" with Sync now. The scheduled check queues a run after 3 failed checks in a row, so a wiki that stays unreachable gets flagged.
- **A run failed in the last 30 minutes.** The scheduled check doesn't queue another one. Sync now always can.

## Storage (global_settings bucket of each environment)

| Key | What |
|-----|------|
| `help/videos-admin/current.json` | The copy shown (`AdminHelpPointer`): commit, dates, bundles' keys and hashes, pictures, previous copy |
| `help/videos-admin/status.json` | The last scheduled check (`AdminHelpCheckStatus`): time, ETag, result, error, failures in a row |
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
| `GET /api/help/copy` | every admin role | The copy shown, or null before the first sync |
| `GET /api/help/bundle/:locale` | every admin role | The guide in `en` or `ar`. The ETag is its SHA-256, and a request that already has it gets 304 |
| `GET /api/help/pictures/:hash` | every admin role | A picture (webp, immutable) |
| `GET /api/help/sync` | every admin role | Help status: the copy, the last check, recent runs, `canSync` |
| `POST /api/help/sync` | `help:sync` (admins, super admins) | Sync now, audited as `content:help:sync` |

## Help ids the admin uses

`pnpm check:admin-help` collects every help id the admin code names: `<AdminHelpTip id>`, `helpId=`, `data-help=`, and links into the guide. It requires two generated files to be up to date:

- `packages/admin-help/used-ids.json`. The wiki's help check reads this from `main`, so a wiki change can't remove an id the admin still shows.
- `packages/shared-types/src/admin-help-ids.ts`. The sync job's check uses this.

After adding a tip, run `pnpm check:admin-help --write` and commit both files. A new id has to exist in the wiki before the sync accepts a copy, so merge the wiki pull request that adds it first.

## Local stack and tests

- Set `HELP_DIST_URL` on api-videos to read help-dist from somewhere else, such as a local folder served over HTTP. Run `node scripts/help/build.mjs --out <dir> --no-history` in the wiki to make one.
- Tests:
  - `apps/api-videos/test/help-sync.spec.ts`: the job through the real admin-jobs consumer, with GitHub mocked.
  - `apps/admin-api/test/help.test.ts`: the router.
  - `packages/shared-types/test/admin-help.test.ts`: the checks.
