# The admin guide: help synced from the wiki

Wiki: AlUmmahNowWiki `epics/AUN-ADMIN-HELP-admin-setting-help.md` ("The full admin guide", stories AH-20 to AH-27) and `epics/decisions.md` (AH-D3 to AH-D8, 2026-12-09).

The videos admin's help is written in only one place: the wiki's `help/videos-admin/{en,ar}/` folders. You can't edit it in the admin and there's no override. To fix help text, open a wiki pull request. A merged change shows on QA, stage and production within 15 minutes, without a release.

## How a wiki change reaches the admin

1. **The wiki builds help-dist.** On every push to the wiki's `main`, `.github/workflows/help.yml` checks the help and runs `scripts/help/build.mjs`. The build publishes the result to the wiki's public `help-dist` branch. Per app, that is:
   - `manifest.json`: the wiki commit, each bundle's SHA-256 and size, the pictures, and every help id.
   - `bundle.en.json` and `bundle.ar.json`.
   - `pictures/*.webp`.
2. **api-videos checks every 5 minutes.** It does this on the live-sweep cron: every fifth minute in production, every tick on QA and stage. `checkHelpWiki` reads the public `help-dist` manifest directly from `raw.githubusercontent.com` and queues a `help.sync` admin job when the wiki commit differs from the copy shown.
   - When the environment already shows the last version checked, the manifest's ETag in `status.json` makes the next request conditional. The public branch needs no token. Requests give up after 15 seconds.
   - GitHub caches the branch's files separately for up to 5 minutes. The queue checks each downloaded file against the manifest and starts again from the manifest if the hashes differ.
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

4. **admin-api serves the copy** at `/api/help` (`apps/admin-api/src/routers/help.router.ts`). admin-web shows it ([In the admin](#in-the-admin-ah-23)) and falls back to the help built into `packages/admin-help` until the first sync.

## In the admin (AH-23)

admin-web reads the copy on the server (`apps/admin-web/src/lib/help/guide.ts`). Each page view asks admin-api for `/api/help/copy`. A server instance keeps the bundles it has already read, indexed by SHA-256, so it downloads a bundle again only after a sync switches the copy. `lib/help/guide-model.ts` indexes a bundle by:

- page id and alias;
- tip and badge id;
- `/help` slug;
- admin route.

It also checks every link again before turning it into an href (only https, or a path on this admin). A link to a page the copy doesn't have becomes plain text.

| Address | What it shows |
|---------|---------------|
| `/help` | The home: search over the articles, quick links (What's new, Glossary, Troubleshooting, How do I…, Keyboard shortcuts), Needs attention after two failed wiki checks in a row, the areas in menu order, and the Help status card |
| `/help/<wiki path>` | An article, at its wiki path without the language folder (`help/videos-admin/en/costs/overview.md` → `/help/costs/overview`). It has the breadcrumb, the kind, "Updated … in wiki #N", "Synced … from <commit>", Edit on GitHub, the text with "Card on the page" beside each section a card's "!" opens, References (opening in a new tab), See also and What links here. The right column has On this page (folded into a button on a phone) and Page info (area, who it is for, help id, wiki file, Open the page) |
| `/help/<area>` | Every article about one area as in the menu, by kind |
| `/help/glossary`, `/help/runbooks`, `/help/tasks`, `/help/whats-new` | The listings |

A wiki page whose slug matches an area or a listing wins. Before the first sync, or while admin-api can't serve the copy, `/help` and `/help/platform-settings` show the help built into `packages/admin-help`, with a note saying so. Every "Learn more" link works either way.

**Help beside the page** (`components/help/HelpPanel.tsx`):

- The header's help button (between search and the bell), F1, or ⌘/ (Ctrl /) opens the article for the page underneath. On a phone, use Help for this page, the first item of the Menu.
- The article is found by the longest route that matches; a page article wins over a task guide.
- The panel is a side region beside the page (`role="complementary"`, not modal). The page moves over by the panel's width and stays usable. In Arabic it opens from the left.
- On a phone it is a bottom sheet: a modal dialog that keeps Tab inside.
- Focus moves to the article's title when it opens, and back to what opened it when it closes. Esc closes it.
- Its state is the URL (`lib/help/panel-url.ts`):
  - `?help=` is help for this page. Once the article is found, it is replaced by the article's id, so the address can be shared.
  - `?help=<id>` opens a page id, an alias, or a card's or badge's tip id, which opens the section that explains it.
  - `?help=<id>%23<anchor>` opens a section. `?help=<id>#<anchor>` written by hand works too.
- Links to other help pages open in the panel, each as its own history entry, so Back goes to the one before and then closes the panel. Close goes back past every entry the panel opened.
- When the page has no article, the panel lists the articles of its area. Open the full article goes to `/help/<slug>`.
- The panel reads the article through the server action `helpPanelPage` (`lib/api/help.ts`).

Every admin role sees every page. The roles a page is for are shown as a tag, and buttons inside help still follow permissions (AH-D5). There are no tours and no "Was this helpful?" (AH-D6, AH-D7).

**Pictures** are placed after the heading they belong to, or after the introduction, in light and dark (the one for the admin's mode shows) and desktop and phone (a `<picture>` source under 768 px). They come from the screenshots pipeline (AH-27). Until a version exists, nothing shows. `/api/help/pictures/<hash>` streams them from admin-api with the session's token.

## When something goes wrong

The admin always keeps showing its last good copy.

- **A copy fails its check.** Examples: an id the admin uses is missing, the languages don't match, or the format is unknown. The run stops at once without retries, because retrying can't fix the wiki's content. It raises an Errors page item, "The admin guide from the wiki failed its check", with Sync now. On Jobs the failure reads "What the job read failed its check", never "something is gone" (a missing help id is a gap in the wiki, not a deleted file).
- **The wiki moved on while a copy failed its check.** Before a run fails a copy's check, it reads help-dist's manifest again. If help-dist now publishes another commit, the copy it checked is superseded: the run starts again from the manifest and checks the newer build, and nothing is flagged. So a Retry, a run that resumes mid-way, or a run queued before the wiki was fixed never keeps re-checking an old commit. Files are always read from the help-dist branch (one commit, force-pushed on every publish); a `head` pin left in the params of a run queued before 2026-12-12 is dropped when the run resumes.
- **The wiki is public input.** Anyone can open a wiki pull request, so everything read from it is checked before it is stored or shown. The check never throws, whatever the input.
  - Sizes: the manifest at most 1 MB, a bundle 8 MB, a picture 2 MB. Each file is read as a stream and given up on once it is over its cap.
  - The manifest: at most 2000 pictures, each named like the build names them with a 16-hex hash; each bundle's file is `bundle.<locale>.json`.
  - Pages: the text tree has only the node types the wiki writes, nested at most 32 deep. Links go only to https pages or paths on this admin. A page's route, its areas' routes and its pictures' routes are paths on this admin; its wiki path is a help page of this app and language. The last update's SHA and pull request are well formed, and aliases and badges are lists.
  - Pictures: the bytes must match the manifest's hash and be WebP (`RIFF … WEBP`). admin-api serves them with `X-Content-Type-Options: nosniff`.
- **Files from two builds, or storage changed under the run.** This covers a bundle that doesn't match its manifest, a copy removed meanwhile, or `current.json` written while this run switched. The run starts again from the manifest a minute later, with every step reset, up to 10 times. The count goes with the run through every step.
- **The wiki can't be read.** The queue retries the step with backoff. On the last attempt the run ends itself. It raises the Errors item "The admin guide could not be synced from the wiki" with Sync now, frees the lease, and saves its params as the manifest step (forced), so its Retry on Jobs reads the wiki again. The scheduled check queues a run after 3 failed checks in a row, so a wiki that stays unreachable gets flagged.
- **A run failed on the same wiki commit in the last 30 minutes.** The scheduled check doesn't queue another one. A new commit is tried at once, and Sync now always can.
- **The Errors item closes itself** when a run switches to a copy, or a run finds this environment already shows the wiki's commit. The scheduled check closes it too when it finds nothing new after failed checks, or after a failed run (a Sync now of the commit shown). It posts under the cron's `ctx.waitUntil`, so the post isn't cut off when the cron ends.
- **Failure messages** are cut to 2000 characters before they reach the job's record, and a check stops collecting problems after 20.
- **Sync now on the Errors page** calls `POST /internal/help/sync`. It is on admin-api's retry allowlist (`SERVICE_RETRIES` in `apps/admin-api/src/lib/errors-actions.ts`) and needs `help:sync` on top of `errors:manage`, as on Help status.

## Storage (global_settings bucket of each environment)

| Key | What |
|-----|------|
| `help/videos-admin/current.json` | The copy shown (`AdminHelpPointer`): commit, dates, bundles' keys and hashes, pictures, previous copy |
| `help/videos-admin/status.json` | The last scheduled check (`AdminHelpCheckStatus`): time, the wiki commit and the manifest's ETag, result, error, failures in a row |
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

After adding a tip, run `pnpm check:admin-help --write` and commit both files. The app's release checks compare the generated inventory with the published manifest. Merge the wiki pull request that adds the bilingual entry and wait for the Admin help workflow to publish it before merging the app pull request.

## Local stack and tests

- Set `HELP_DIST_URL` on api-videos to read help-dist from somewhere else, such as a local folder served over HTTP. Run `node scripts/help/build.mjs --out <dir> --no-history` in the wiki to make one.
- Tests:
  - `apps/api-videos/test/help-sync.spec.ts`: the job through the real admin-jobs consumer, with GitHub mocked.
  - `apps/admin-api/test/help.test.ts`: the router.
  - `packages/shared-types/test/admin-help.test.ts`: the checks.
  - `apps/admin-web/test/admin-help-guide.test.ts`: the index, link checks, routes, pictures, the panel's URL and the renderer.
  - `apps/admin-web/e2e/35-admin-guide.spec.ts` (local stack, shared-state project): the home, an article and the panel in English and Arabic, the phone sheet, with axe on each. It puts its own copy in the stack's `global-settings` bucket and puts back what was there.
