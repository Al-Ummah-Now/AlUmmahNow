# Error reporting and the admin Errors page

Users never see raw errors. Every app reports what went wrong; admins see it,
grouped, on the videos admin **Errors** page (admin-web `/errors`), together
with **needs-action items**: failed jobs, dead-lettered queue messages, emails
that were not sent, AI steps or admin jobs that failed. Each item links to the
thing that failed and, where possible, has a **Retry** button.

Standing rule: *always async, queues, retry; errors flag an admin for action.*
If your feature can fail in a way someone has to look at, report it here
(see [Reporter API](#reporter-api)).

## Pipeline

```
browser (web, admin-web)        Workers (api-videos, processor, scheduler,
  createErrorReporter             websocket, web/admin-web SSR, admin-api;
                                  Auth (AlUmmahNowAuth) with its own copy, app 'auth')
  batched, deduped, sampled       reportServerError / withErrorReporting
  → same-origin POST /api/errors  reportNeedsAction / resolveNeedsAction
  (sendBeacon on page hide)            │
        │ (app route adds key,         │ X-API-Key: INTERNAL_API_KEY
        │  X-Client-IP, UA)            │
        └──────────► admin-api POST /internal/errors ◄──┘
                     key check, ≤ 20 events / 64 KB, scrub again,
                     browser batches: app/user only as the proxy vouches
                     (X-Report-App, X-Client-User-Id), counts capped, test
                     only outside production, items namespaced, no retry;
                     per-IP rate limit (60/min) → 202
                            │
                     queue al-ummah-now-errors[-stage|-qa]
                            │  consumer: admin-api (max_retries 5, backoff 10 s → 5 min)
                     D1 REPORTS_DB: groups, samples, items, alerts
                            │  after 5 failures
                     queue al-ummah-now-errors-dlq[-env] (admin-api, every 15 min, 10 tries)
```

The queue keeps a batch once admin-api has it. On the way there, a Worker's reporter (`postReport`) tries a dropped
connection, a 5xx or a 429 three times in all (after 1 and 4 s, within the 30 s of `waitUntil`). A batch given up is
logged by the sending Worker: `[Errors] A report did not reach the Errors page`, with its references and item keys.

Without an `ERRORS_QUEUE` binding (local `wrangler dev`) the batch is written
inline. admin-api's own errors go through the same queue.

## What is stored (admin-api migration `0012_error_groups.sql`)

| Table | What |
| --- | --- |
| `error_groups` | One row per fingerprint per environment: app, kind, message, culprit (first app frame), normalised route, status (`new`, `acknowledged`, `resolved`, `ignored`), occurrences, affected users, first/last seen, first/last release, resolved release, assignee, last alert, `test` flag. |
| `error_events` | Raw samples (scrubbed), at most 50 per group, 30 days: reference, release, Worker version, route, method, status, locale, theme, browser, OS (parsed; the user agent is never stored), `usr_` id, request id, stack and symbolicated stack. |
| `error_refs` | Every reference → its group (30 days), so a quoted reference is found after its sample was trimmed. |
| `error_group_users` | Distinct accounts / anonymous visitors (keyed hash of IP + browser), capped at 10 000 per group. |
| `error_group_releases` | Occurrences per release. |
| `error_hourly` | Occurrences per UTC hour (sparklines, timeline, spikes), 30 days. |
| `error_releases` | When each release was first seen: orders releases for "recurred in a newer release". |
| `error_actions` | Needs-action items: one per item key, link, retry spec (server side only), status (`open`, `retrying`, `resolved`, `dismissed`), attempts and last result. |
| `error_group_activity` | Audit log and timeline: created, status changes, assignment, notes, automatic reopenings, alerts, retries, item changes (actor id and email). |
| `error_rate` | Fixed-window counters (client rate limit, per-group sample cap, alert mail limit). |

**Fingerprint** = app + error name + normalised message (ids, numbers, quoted
values and URLs replaced) + top 3 app stack frames (function + file without
build hashes or line numbers; original sources when symbolicated) +
normalised route (`/:locale/video/:id`). Needs-action items group by
source + title instead.

**Resolve** remembers the newest release the group was seen in. A later
occurrence from a release first seen after that one reopens the group
(`reopened` in the timeline); an old tab still on the resolved release does
not. A needs-action item that fails again reopens its group too.

**Retention** (admin-api cron `17 3 * * *`): samples, references, hourly
counts and user keys after 30 days; groups not seen for 90 days; E2E test
groups after a day; source maps in R2 after 90 days.

**Versioned needs-action updates** (`NeedsActionInput.version`, migration
`0062`) order the reports and resolves of one item, which can arrive out of
order through the retrying errors queue: an update older than the item's
version is ignored, and a versioned resolve leaves its version as the key's
watermark (`error_action_versions`) even when it found no open item, so a
late, older report can't reopen it. Watermarks are pruned with the rest of
the error data after 30 days (`ERROR_RETENTION_DAYS`). So that a report
older than a pruned watermark is never applied again, ingest ignores a
versioned report or resolve whose version is an ISO date or time older than
that same window (`isStaleActionVersion`, `lib/errors-store.ts`, #2288): the
occurrence still counts on its group, but the item is neither created,
updated, reopened nor resolved, and no watermark is written. Unversioned
updates, versions that are not ISO dates (any other fixed-width text) and
future versions are applied as before.

**Alerts**: production only, to the admin accounts on the **Errors** list of videos admin → Platform settings →
Alert recipients (#1433; the support inbox by default, each admin can turn it off under Notifications), for
new groups and spikes (this hour ≥ 50 and ≥ 10× the previous 24 h average),
at most one per group per 6 hours and 10 mails an hour in all. Never for
test errors. Each alert is recorded in the group's timeline. Items of child safety
reports and cases (`isChildSafetyErrorKey`) are never in these: each super admin of
the staff list is mailed instead (`lib/moderation/safetyMail.ts`), and only super
admins see them on the Errors page.

**Scrubbing** (`@al-ummah/shared-types` `scrubText`/`scrubUrl`/`scrubEvent`),
in the reporter and again on ingest: emails, bearer tokens, JWTs, secret-like
`key=value` pairs, OAuth `code`/`state`, long opaque strings and IPv4
addresses become placeholders; URLs keep only their path and a few harmless
parameters (`v`, `t`, `list`, `tab`, `page`, `sort`, `q`, `lang`, `theme`).
The only user identifier is the `usr_` account id.

## Reporter API

Everything is exported from `@al-ummah/shared-types`.

### In a Worker

Every Worker binds `INTERNAL_API_KEY` and gets the ingest URL as the var
`ERRORS_INGEST_URL` (`https://admin.api[.stage|.qa].alummahnow.net/internal/errors`).
Reporting never throws and never delays the response (it uses `waitUntil`).

```ts
import { withErrorReporting, reportServerError, reportNeedsAction, resolveNeedsAction } from '@al-ummah/shared-types';

// 1. Uncaught exceptions and 5xx answers of a fetch handler: wrap it.
//    A crash is answered with { error: 'Internal server error', reference } and X-Error-Ref.
export default { fetch: withErrorReporting('api-videos', app.fetch) };

// 2. An error you caught and handled but someone should know about:
const ref = reportServerError('scheduler', env, ctx, error, { route: 'cron:publish', extra: { videoId } });

// 3. Something an admin must act on (a job gave up, a message dead-lettered, a mail bounced):
reportNeedsAction('processor', env, ctx, {
  key: `dlq:${messageId}`,          // stable: reporting the same key again updates one item
  source: 'dlq',                    // queue | dlq | processing | email | ai | admin-job | scheduler | upload | other
  title: 'Queue message dead-lettered',
  message: failureReason,           // why (scrubbed), shown on the item
  itemType: 'dead-letter',
  itemId: messageId,
  itemUrl: `/videos/${videoId}`,    // admin-web path, or https URL on alummahnow.net
  retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: deadLetterId } },
  retryLabel: 'Replay message',
});

// 4. The feature fixed it itself (a later attempt worked): close the item.
resolveNeedsAction(env, ctx, `dlq:${messageId}`);
```

Queue consumers: report in the branch where a message is given up
(`attempts >= max_retries`, or the DLQ consumer), not on every retry.

A report made without a `ctx` is not awaited, so it is cancelled when the invocation ends. Open
the queue handler's trail with its ctx (`runWithErrorTrail({ job: batchJob(batch), ctx }, …)`, as
api-videos and the processor do) and every report made inside it without one is kept alive by
`ctx.waitUntil`. Until 2026-12 the admin jobs' failure flags (`onImportAttachFailed` and others)
were posted that way and never arrived.

Admin jobs (api-videos `lib/admin/jobs.ts`): a job that fails for good is recorded `failed` and
acked; it is not sent on to the DLQ as well. Its Errors page item is its kind's own (import attach,
billing, support, cards, ...) or the generic "Admin job failed: <kind>" item with a Retry
(`/internal/admin/jobs/retry`, the permissions of the job's kind). Only a failure that could not
be recorded reaches the DLQ, where the item links to the job (an admin job cannot be replayed).

A worker killed in the middle of a step (a CPU, memory or time limit) runs no code afterwards, so nothing
records that failure. The next delivery does: when the last delivery finds the one before it cut off, it
marks the job `failed` instead of running the step again. A last delivery that is itself cut off leaves the
job to the watchdog (`sweepStalledJobs`), which stops it without sending it again. The watchdog sends any
one step again at most `MAX_STALLED_RESENDS` times (`admin_jobs.resends`; a finished step or a Retry starts
the count over). A handler sees `status: 'running'` when the delivery before it was cut off and can leave out
the work that may have caused it: the duplicate scan then indexes the video without reading its media.

A deletion marks what it is deleting (`lib/privacy/erase-targets.ts`), so that no two runs of a job delete the same
thing at once. A run that ends or stops with an error gives its mark back. A run that meets another one's mark
(`PartTaken`: video and channel purges, `user.erase-media`) waits without using a try, looks again every 10 minutes
and goes on when the mark is gone or an hour old; Jobs says that it waits, and until when. The next try of the same
queue message knows its own mark and goes on at once.

### Error context (what an admin needs to act)

Every event can carry a `context` (`ErrorContext`, `error-reporting/context.ts`), stored per
sample in `error_events.context_json` (admin-api migration `0037`) and shown on the error detail
page. Ids only; it is scrubbed by the reporter and again on ingest.

| Field | Filled by |
|---|---|
| `worker` | ingest: the app's Worker script in that environment (`workerNameFor`), unless the reporter sent one |
| `videoId`, `channelId` | ingest: from the route (`idsFromRoute`); the code: `noteIds()` or `context` |
| `upstream` `{ service, status, route }` | the trail: the last fetch that answered 5xx or failed; the code: `noteUpstream('REPORTS_DB', 500)` for bindings |
| `breadcrumbs` (last 12) | the trail: every fetch (`GET host/templated/path → status`); the code: `breadcrumb('step', '…')` |
| `job` `{ queue, id, attempt }` | queue consumers: `runWithErrorTrail({ job: batchJob(batch) }, …)`; crons: `{ id: 'cron:<name>' }` |

The request trail is server only (`node:async_hooks`), imported separately:

```ts
import { runWithErrorTrail, breadcrumb, noteIds, noteUpstream } from '@al-ummah/shared-types/error-trail';
```

Importing it registers it with the reporter: `withErrorReporting` then opens one trail per
request, and every `reportServerError` / `reportNeedsAction` inside it carries the trail. Never
put names, emails, titles or bodies in a breadcrumb. api-videos, processor and admin-api load it
(requests and queue batches); other apps get `worker` and the route ids from ingest.

### In the browser (web, admin-web)

**Every client-side error path reports.** Each app has one reporter, created
in `src/lib/errors/reporter.ts` with the app's context (release
`NEXT_PUBLIC_RELEASE`, Worker version, environment, route, locale, theme,
`usr_` id) and installed by `ErrorReportingProvider` in the root layout.
These are wired in already:

| Path | How it reports |
| --- | --- |
| Uncaught errors, unhandled rejections, failed `/_next/` chunk loads | window listeners (`install()`) |
| `logger.error()` from `@/lib/logger-client` or `@/lib/logger` (browser) | forwarded automatically (`forwardLoggedError`, kind `caught`): the Error in `data` (or `data.error`), plus the log message and primitive fields of `data` as context |
| Error boundaries (`FriendlyError`) | kind `boundary`; a server render error keeps the digest reference |
| Version skew | `lib/version-skew/report.ts` `reportVersionSkew` (kind `skew`), then the skew recovery |
| Uploads (`useBatchUpload`, `BatchUploadManager`, `components/videoUpload`) | `lib/upload/report-upload-error.ts`: step (`auth`, `resume`, `initiate`, `queue`, `start`, `tus`, `retry`, `complete`, `schedule`), file count, total and file size, MIME type, HTTP status, the API's own reference, bytes sent; never file names |
| API helpers (`lib/api/api-client.ts`, `lib/api/upload-client.ts`) | kind `fetch` with endpoint, method, status and the API's `X-Error-Ref` (401/404 are not errors) |
| Server side (render, route handlers, Server Actions) | `src/instrumentation.ts` `onRequestError` |

Delivery: shown errors are sent at once; background ones are batched,
deduplicated (3 in full, then counted) and sampled (network failures 25%),
at most 30 a page, and flushed with `sendBeacon` when the page is hidden.
They go to the same-origin `/api/errors` route, which adds the internal key,
the IP (per-IP rate limit in admin-api, never stored) and user agent, and
queues them in admin-api.

```ts
import { reportError, reportNeedsAction, withoutErrorForwarding } from '@/lib/errors/reporter';

// A failure the UI handles: report it and show the reference with your own friendly message.
const ref = reportError(error, { kind: 'fetch', shown: true, status: res.status, extra: { endpoint: 'comments' } });

// You report it yourself with better context: keep your own log line local.
withoutErrorForwarding(() => logger.error('[comments] post failed', { ref, error }));

// Something only an admin can fix (no Retry from the browser: retry specs from browsers are dropped).
reportNeedsAction({ key: `upload-finalise:${videoId}`, source: 'upload', title: 'Upload could not be finalised', itemUrl: `/videos/${videoId}` });
```

Do not show `error.message` to users. Show the friendly screen
(`FriendlyError`) or your own copy plus the reference
(`uploadErrorMessage(friendly, ref, lang)` for uploads).

### Retry actions

Retry specs run only in admin-api (`apps/admin-api/src/lib/errors-actions.ts`),
and only what is registered there:

- `{ kind: 'builtin', handler, args }` — a handler in `BUILTIN_RETRIES`
  (today: `contact-email` queues a Contact us email that failed for good
  again; `lib/contact-mail-queue.ts` raises that item when the mail queue gives
  up, and the inbox's own Retry closes it; `device-tokens` queues a "Sign out
  this device" revocation at auth again, raised by
  `lib/deviceTokenRevocation.ts` when that call gives up, #442;
  `analytics-engine` ("Check again") re-tests `CF_ANALYTICS_TOKEN` against the
  Analytics Engine SQL API after the Web vitals or Abuse panel was refused,
  raised by `lib/analytics-engine.ts`, one item per panel).
- `{ kind: 'service', service, path, body }` — POST with the internal API key
  to an allowlisted path of a Worker admin-api has a service binding to
  (`SERVICE_RETRIES`; today: `processor` `/dlq/replay` replays a dead letter and
  `/internal/review/images/resend` sends a saved image check result again,
  `scheduler` `/failed/retry` puts a failed scheduled publish back on the schedule;
  `api-videos` `/internal/shorts/runs/retry` and `/internal/shorts/extracts/retry` run a Short
  suggestion or a Shorts export that gave up again, see `docs/features/shorts-jobs-admin.md`).

To add a retry: register the handler or the service path, add the service
binding to `apps/admin-api/wrangler*.jsonc` (production, stage and QA) and to
`scripts/release/apps.ts`, then report items with that spec. A successful
retry resolves the item; a failed one keeps it open with the reason; a 404
dismisses it. Every attempt is in the group's timeline.

### Needs action: one notice per cause (#2198)

Owner rule: one notice per cause, with one Retry; items close by themselves
when the cause is fixed or the work later succeeds.

- **Cause** = the item's group (reporter app + `source` + title) + its
  normalised reason (`error_actions.cause_key`, `ec_` + hash, migration 0059;
  older rows get theirs from the hourly sweep or when their group is opened).
  The Needs action tab (`GET /api/errors/causes`) lists causes: count, first
  and last seen, the latest Retry result (the history is the group's
  activity), **Retry all**, **Dismiss all** and the newest items with their own
  Retry. The group page pages through every item of a cause
  (`GET /api/errors/groups/:id?cause=&itemsOffset=`).
- **Retry all** (`POST /api/errors/causes/retry`): the cause's open items the
  admin may retry go to `retrying`, marked with the run's id
  (`error_actions.retry_run`), and one `cause-retry` message (run id, the
  admin, their roles) goes on the errors queue (`lib/errors-causes.ts`). The
  consumer runs each item's own Retry, 20 per delivery, and queues the next
  step; a redelivery skips items attempted since the run started. A run
  retries only the items it started with, and checks each one again against
  the admin's permissions (and child safety visibility) before it runs; a
  refused item goes back to open with why. A step that throws is retried with the
  queue's backoff, then the errors DLQ; a run that gives up puts its items
  back to open with the reason and raises the item "Retry all did not finish"
  whose Retry (`errors-retry-cause`) queues the run again as the admin who
  presses it (only on a group they may see; on a child safety group the flag
  is a child safety item, so only super admins see it). Items left in
  `retrying` for 6 hours go back to open.
- **In the reader's language.** Reporters store English; the page shows every
  known title in en and ar (`errors/needs-action-copy.ts`, messages
  `needsActionCopy`: the English message is the stored title, templated titles
  such as "Queue message dead-lettered (AdminJob)" go through a pattern and
  drop code names), the reason as one localized line (transcode codes through
  `lib/media/transcode-reason.ts`, caption, timeout, not-found, rate-limit and
  status-code shapes, else one line per source) with the stored words under
  **Details**, and the latest Retry result as a localized kind (the stored
  words stay in the group's activity). Only an unknown title is shown as
  stored. A new reporter title adds its message in en and ar.
- **Badges count causes, not items.** Needs action = open causes; All errors =
  new groups seen in the last 7 days; the nav badge = open causes + new
  groups (last 7 days) without open items. `GET /api/errors/counts` returns
  them (`openCauses`, `newRecent`, `newRecentWithoutItems`, `quiet`) next to
  the old item count (`openActions`).
- **Auto-close.** Resolving a group resolves its open items; ignoring it
  dismisses them. A caption job that finishes resolves the items of older
  failed jobs of the same video and language. The **hourly sweep**
  (`lib/errors-sweep.ts`, admin-api cron) closes only what it can verify:
  caption job items whose job is ready, cancelled or superseded by a newer
  ready job; dead letters of admin jobs that later succeeded (or were
  cancelled; the job id is the item's, or the processor reads it from the
  stored dead letter, `POST /dlq/describe`), and of failed ones whose own
  "Admin job failed" item is open; dead letters of a category suggestion once the
  video has one, is gone, or only an upload form had asked; dead letters of a review's check once the
  review has a result or a decision (for example after "Check again"; an
  image's result must have reached the post or picture too, as for the
  "Image check result not applied" items); dead
  letters already replayed;
  transcode items whose video was ready after the failure. Anything still
  failing stays open inside its cause. The sweep is also the one-time
  cleanup of older items: no hand-run script.
- **Quiet groups.** A new or acknowledged group with no event for 7 days,
  no open items, and a newer release of the same app in that environment
  since its last event is resolved automatically (activity actor `auto`). It
  is safe: an occurrence from a newer release reopens it. A quiet group
  without a release (it could not reopen) is not resolved: it shows a
  **Quiet** chip and leaves the All errors badge.

## Users see

- Error boundaries (`app/global-error.tsx`, `app/error.tsx`, per-segment
  `error.tsx`, `not-found.tsx`) in web and admin-web render `FriendlyError`:
  themed, en/ar with RTL, an action that fits (Try again, Reload, Go home,
  Sign in again), the reference `ERR-XXXX-XXXX` with a copy button and, on
  the videos site, a link to `/[locale]/contact`. Never a stack, a framework
  URL or an internal id.
- Server-rendering errors: the server reports from `instrumentation.ts`
  `onRequestError` with a reference derived from Next's digest
  (`errorRefFromDigest`); the browser boundary computes the same reference
  from the digest it receives, so the user's reference finds the server
  event.
- Version skew (a deploy while the tab was open: failed server action,
  missing chunk) is reported with kind `skew`, then handed to the
  skew-recovery flow (event `aun:version-skew`): reload, but never during an
  upload.

### A page whose data breaks off

Next streams each page. When the connection drops part way, the reader's error ("Error in input stream" in
Firefox, "network error" in Chrome) lands in the error boundary. `isBrokenStreamError` and the rest are in
`packages/shared-types/src/error-reporting/page-stream.ts`:

- A refresh of the page in use is read to its end first and asked for once more if it breaks
  (`replayBrokenRefreshes`, installed by `ErrorReportingProvider`), so the page and what was typed into it stay.
  Reported as `caught` with `refresh` and `recovered`.
- Otherwise the boundary loads the page again by itself once a minute at most (`useStreamRetry`), reported with
  `screen: loading-again`. A second break shows the error with **Try again**.
- The broken answer's metadata renders in Next's `Head`, outside every `error.tsx`. It can throw into `global-error`
  even after the page's second answer came whole, so `global-error` has one automatic load of its own, of the whole
  document. The layouts (the player, text typed in the header) are lost then.
- **Try again** calls Next's `retry`, which asks the server. `reset` only renders the same broken data again: pass
  both from every `error.tsx`.

## API error envelope

Every 4xx/5xx JSON answer from api-videos and admin-api leaves in one shape
(`packages/shared-types/src/api-error.ts`; wiki AUN-FEATURES §5.2, decision O40):

```json
{ "success": false, "code": "feature_off", "message": "Live streaming isn’t available right now.",
  "lang": "en", "action": "none", "feature": "live", "error": "…old value…" }
```

- `middleware/error-envelope.ts` (registered outermost in both workers) fills it in for every
  error answer, old endpoints included, and the onError answer. Endpoints keep returning
  `{ success: false, code }` (or the old `error`); the middleware adds the rest.
- `message` comes from `API_ERROR_CATALOGUE` (en + ar) for a known `code`; `feature_off` takes the
  feature's own message from the registry. An uncatalogued `code` keeps the endpoint's English
  `message` for English callers only; everyone else gets the status fallback. A 5xx never carries
  exception text (the legacy `error` is "Internal server error" outside development).
- Language: the language the user chose in the app, never the browser's. `X-App-Locale` (`en` or
  `ar`), else the request's `?lang=` or `/ar/`·`/en/` path prefix, else English. `Accept-Language`
  is never read, so a user on the English interface with an Arabic browser gets English. Answers
  send `Vary: X-App-Locale` and `Content-Language`. Every client (web, admin-web, Android, iOS,
  Tools) sends its interface language in `X-App-Locale` on every API call.
- `action`: `retry`, `sign_in`, `update_app`, `contact_support` or `none`. `retryAfter` mirrors
  `Retry-After`; `reference` mirrors `X-Error-Ref`.
- Endpoints answer errors with `apiError(c, status, code, extra?, headers?)` from the worker's
  `lib/api-error.ts` (the body comes from `apiErrorBody` in shared-types), never a hand-written
  `{ success: false, ... }`. `pnpm check:error-bodies` (CI `test` job) fails on a new one;
  files written before it are listed in `scripts/ci/error-bodies-baseline.txt` with their count,
  which may only shrink, so a file moves to `apiError` when it is next changed (`--write` updates
  the baseline). A `success: false` that isn't an HTTP error body says so with
  `// error-body: not-http`.
- Clients read it with `parseApiError(status, body)`: branch on `code`, and for a code they don't
  know show `message` as sent. Add a code to the catalogue rather than writing text in an endpoint;
  codes are never renamed. The OpenAPI contract documents the shape as `ApiError`.

## Release wiring

- `scripts/release/ensure-resources.ts --env <env>` creates the error queues
  and the source-map bucket when missing (QA deploy, stage, production).
- `scripts/release/upload-sourcemaps.ts` uploads the web apps' browser source
  maps to `al-ummah-now-sourcemaps[-env]` as `<app>/<release>/_next/static/...js.map`
  and deletes them from the deployed assets (never public). `<release>` is
  `NEXT_PUBLIC_RELEASE`, the first 12 characters of the build commit.
- admin-api binds `ERRORS_QUEUE` (producer and consumer), the errors DLQ
  consumer, `SOURCEMAPS`, `PROCESSOR` (service) and runs the retention cron;
  all checked by `scripts/release/apps.ts`.
- Release E2E `apps/web/e2e/release/errors.spec.ts` triggers a controlled
  client error and a server 500 through the test-only page
  `/[locale]/dev/error-test` (stage and QA only), checks the friendly page in
  en and ar, finds the group by the reference on the admin Errors page,
  resolves it and deletes the test group.
