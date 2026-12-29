# Jobs dashboard

Operations → Jobs (`/operations/jobs`) shows every background job of the platform in one list, live. It is on while the **Live jobs dashboard** switch is on (Features page, `jobsDashboard`, off by default). While it is off, the page shows the earlier list of admin jobs. Retry and Cancel have a switch of their own (see [Actions](#actions)). The design was reviewed in #2522. This page describes what was built.

Queue backlog and delivery metrics stay on [Operations → Queues](./LIVE_OPS.md). The specialist pages (Transcoding, Caption jobs, Shorts jobs) stay too, and a job links to its own.

## How a change reaches the page

```
job table ──trigger──▶ job_outbox ──┐
 (search, reports, costs, status)   │ poke (2 s)         ┌▶ job_head, job_attempt, job_event
                                    ├▶ al-ummah-now-jobs ─┤   (REPORTS_DB, admin-api only)
work with no job table ──event──────┘  (admin-api)        └▶ websocket hint ─▶ page reads the API
```

1. **The change and its record are one write.** Each job table has triggers that copy the row into `job_outbox` in the same database and transaction. A job can never change without its outbox row, and no producer code had to learn about the dashboard.
2. **A poke asks for a read.** Workers that change jobs send `{type: 'poke', db}` to `al-ummah-now-jobs` (`pokeJobs`, at most one per database every 1.5 s from a worker). A lost poke costs time, never data: admin-api also reads every outbox every five minutes. `cost-monitor` and `status` have no poke and rely on that tick.
3. **admin-api folds changes in** (`apps/admin-api/src/lib/jobs-dashboard/`). One delivery at a time reads the outbox in order, applies it and deletes it. Applying the same change twice does nothing (`last_eid`, and the order of `(ord_at, ord_seq)`). A late success never reopens or overwrites a cancelled job.
4. **Counts are triggers on `job_head`** (`job_gauge`, `job_hour`, `job_spend`), in the same write as the job, so the totals always equal the rows.
5. **Open pages get a hint** on the admin websocket: `{kind: 'job-head', id, revision}` on `jobs`, or a masked one on `restricted`. It holds no title, reason or log. The page then reads the API with its own permissions.

Work with no job table sends the whole change instead (`emitJob`): dubs (their state is in the video's R2 object), scheduled publishes (an R2 entry), the app release index, and dead letters.

## Sources

`packages/shared-types/src/jobs-dashboard/sources.ts` has one adapter per source. It maps the stored status to one of the states below and the stored error to a fixed reason code. `registry.ts` assigns every admin job kind, queue message and queue to a pipeline. Its test fails when a new one has no line.

| Pipeline | Sources |
|---|---|
| Transcoding | `media_jobs`, `media_backfill_runs`, `media_bunny_removals`, dead letters of the transcode queue, admin jobs (retry, cancel, thumbnails, originals) |
| Captions & translation | `caption_jobs` (also the kids check's own transcripts, kind `transcribe-kids`), caption title jobs, dead letters |
| Shorts | `short_suggestion_runs`, `short_extractions` |
| Audio tracks | tracks and packages (events) |
| Imports | `yt_imports`, `video_pull_jobs`, failed files of `import_items`, admin jobs (`import.*`) |
| Publishing | scheduled publishes (events), shared cards, channel designs |
| Moderation | `content_reviews`, `category_suggestions`, `auth_moderation_requests` |
| Email | newsletters and their emails, contact emails, status emails, cost alerts |
| Duplicates | admin jobs (`duplicates.*`) |
| Social posting | `social_deliveries`, `social_webhook_deliveries` |
| Release notes | `release_notes_jobs` |
| App releases | the release index (events) |
| Cost collector | `cost_job_progress` |
| Status checks | `component_state` (a check that could not read is a failure; an outage it found is not) |
| Admin jobs | every other `admin_jobs` kind, retention purges |
| Events & indexing | `index_repairs`, `account_events_received`, search and analytics admin jobs, dead letters of the main queue |

States: `queued`, `running`, `retrying` (an attempt failed and the next is due), `waiting` (a budget, a setting, a date or a person), `succeeded`, `skipped`, `cancelled`, `failed` (the job gave up), `dlq` (its message did). A rejected video is a `succeeded` check, never a failure.

Known limits:

- A transcode is one job per video (`transcode:<videoId>`). A new transcode is a new run of it, with its own attempts.
- A file of a browser import appears only once it fails. Its bytes are on the admin's computer, so the server cannot retry it.
- A scheduled publish appears when it is first tried. Until then it is a plan.
- A Contact us email that is dead-lettered is counted once, as its own job.
- The dashboard starts with what changes after the migration. Earlier jobs appear when they next change. `startsComplete` marks a log that began before that.

## What is never shown

- Raw error text. Adapters turn it into a reason code (`reasons.ts`), and an unknown text becomes `unknown`.
- The URL of an agent pull, webhook addresses, email addresses, tokens and message bodies. The outbox copies only named columns (`migrations/*_job_outbox.sql`).
- Child safety work (scope `super`), to anyone but a super admin. It is left out of lists, totals and counts, and a direct link answers 404.

## API

All routes are under `/api/ops/jobs` on admin-api, need `ops:read`, and answer 404 `feature_off` while the switch is off.

| Route | Answer |
|---|---|
| `GET /summary?zone=` | Totals for 24 hours, the 16 pipelines, spend since midnight in `zone`, and whether a source is behind |
| `GET /api/ops/jobs?pipeline=&state=&channelId=&kind=&targetKind=&targetId=&from=&cursor=` | Jobs, newest first, 50 per page. No slash at the end of the path: with one it answers 404 |
| `GET /:id` | One job: run, links, what may be done with it |
| `GET /:id/attempts?before=` | Attempts, newest first |
| `GET /:id/attempts/:seq/events?after=` | One attempt's log |
| `GET /:id/export` | The job, its attempts and its log as JSON, with ids and no titles or names, because an erasure cannot reach a file somebody already downloaded (written to the audit log) |
| `GET /actions`, `PUT /actions` | The pipelines whose jobs may be acted on. Only a super admin changes them (audited) |
| `POST /:id/retry`, `POST /:id/cancel` | 202 and the queued action. Needs an `Idempotency-Key` header and `{generation, revision}` from the page |
| `POST /retry-failed/preview` | `{pipeline, channelId?, from?}` → how many failed jobs would be retried, and how many are left out and why |
| `POST /retry-failed` | `{previewId}` → starts it. `GET /retry-failed/:id` is its progress |

Failure rate = failed ÷ (failed + succeeded) runs of the last 24 hours. With nothing finished it is empty, not 0.

The browser never calls admin-api. It calls `/api/jobs/…` on admin-web, which adds the session and passes on only these routes (`apps/admin-web/src/lib/api/jobs-proxy.ts`): `summary`, `list` (the bare path above), `actions`, `retry-failed…`, and `job/<id>…`, where the id is encoded because it may hold a slash.

## The page

`apps/admin-web/src/components/jobs-dashboard/`. From top to bottom: four totals (throughput, failure rate, oldest wait, spend today), the pipelines table (six rows, then all 16), and the jobs with four filters. Super admins also see which pipelines have Retry and Cancel.

- **The address holds the state**: `pipeline`, `state`, `channel`, `hours`, and `job` for the open job. Back, reload and a shared link work. The earlier page's links still open the right list: `status` becomes the matching state, and `kind`, `targetKind` and `targetId` keep their meaning. A value the page does not know is ignored.
- **A job's details** replace the list on the same page: why it stopped, the current attempt's log, older attempts behind **Previous attempts** (each log is read when it is opened), the cost so far, Retry or Cancel, **Export JSON**, and links to the item, the Errors page and the job's own page. Back returns to the same place in the list, with the focus on the row.
- When Retry or Cancel is not offered, the page says why.
- The small charts show whole hours only. The hour under way would always look like a drop.
- Spend counts from midnight in the admin's time zone.
- Codes become words in `lib/jobs/words.ts` (messages `jobs-dashboard.{en,ar}.ts`). A code with no words is shown as the code.

- **Recover lost transcripts** (`captions.recover-transcripts`) also says how many transcripts were sent to be made into captions again and how many could not be found any more, in the words of the earlier page. `GET /api/ops/jobs` reads these two numbers from the job itself (`transcripts`: null while there are none, left out when they could not be read). No other result is sent.

## Live updates

The page listens to the `jobs` topic of the admin websocket, and super admins to `restricted` too. A hint never changes the page by itself. It asks for one read of the API, at most one every five seconds for the list and one a second for an open job (`lib/jobs/refresher.ts`).

| Situation | What the page does |
|---|---|
| Connected | Reads after a hint. **Live** is shown |
| Connection lost | Reads after 5, 10, 20 and 40 seconds, then every minute, each a fifth earlier or later. After ten seconds the page says that updates are paused and offers **Reconnect** |
| Reconnected | Reads once, for what changed meanwhile |
| Tab hidden or browser offline | Does not read. Reads once when it is back |
| A read fails | Keeps the last numbers with their time. A 401 or 403 clears them |

While someone is reading the list (focus on a row, its top scrolled away, or later pages open), rows keep their place. New jobs wait behind a button that says how many there are.

Pages that follow admin jobs on the same topic skip the dashboard's `job-head` events (`withoutJobHeads`), so a busy platform does not make them reload.

## Actions

The dashboard ships read-only. Retry and Cancel need both:

1. the **Retry and Cancel on the jobs dashboard** switch (`jobsDashboardActions`, super admins, off by default), and
2. the job's pipeline to be turned on in the dashboard's action settings (`PUT /actions`). Turn pipelines on one at a time.

An action runs in three steps:

1. **The request checks and records.** The job must be in a state the action fits, the caller needs `errors:manage` and the same permission as the source's own Retry, and the job must not have moved on since the page was read (409 `job_changed`). The command and its audit line are written together. The same `Idempotency-Key` gives the same command, never a second one. One admin may ask for 30 a minute.
2. **The jobs queue does the work.** It checks the switch, the pipeline and the job's run again, then calls the source's own retry or cancel: the ones its specialist page uses, through the same retry registry as the Errors page. Nothing writes to a source's table directly.
3. **The result is recorded.** A source that says no (4xx) ends the command as `rejected`. Trouble (5xx, network) is tried up to five times. After that the command is `failed` and an item opens on the Errors page with its own **Retry**. A command whose queue message was lost is sent again by the five-minute tick.

**Retry all failed** works on one pipeline at a time (owner decision, 13 December 2026). It counts first. The count stands for ten minutes and only its author can confirm it. Only jobs that had failed when it was counted are retried, 50 at a time and at most 1,000. Dead letters, restricted work, jobs that cannot run again and jobs the admin may not retry are left out and shown as such.

What can never be done from here: cancel a deletion or a channel transfer, retry a child safety action, and retry a file whose bytes are on someone's computer.

## Retention and erasure

- A job, its attempts and its log are dropped **30 days after it finished** (owner decision, 13 December 2026), by the daily sweep on the jobs queue. A job counts as finished when it succeeds, fails, is cancelled or is dead-lettered. Open jobs stay until they end.
- Deleting a video or a channel for good takes its jobs with it as soon as that deletion succeeds.
- Erasing an account takes the admin jobs about it and the cost alerts sent to it, and removes its name and email from the actions it asked for here.
- A source row that is deleted takes its job along where the source says so (`removed: 'erase'`).

## When something breaks

| What | What happens |
|---|---|
| A delivery fails | The queue retries it five times, then it goes to `al-ummah-now-jobs-dlq` |
| It is dead-lettered | Kept in `job_quarantine`, and "The jobs dashboard is behind" opens on the Errors page. **Retry** there reads everything again. The page says that its numbers are behind |
| The outbox reads again | The item on the Errors page resolves itself |
| A Retry or Cancel gives up | "A job could not be retried" or "A job could not be cancelled" (`job-command:<id>`) opens on the Errors page with its own **Retry** |
| A source this build does not know | One error line. It happens only when a migration is ahead of the code |

`al-ummah-now-transcode-dlq` had no consumer before this. The processor now stores its messages with the other dead letters and opens an item on the Errors page, with Transcode again for a video.

## Cost

Measured with `apps/admin-api/scripts/measure-job-writes.ts` (D1's own `rows_written`, Miniflare, real migrations), for a caption job. These are the rows the dashboard adds, indexes included:

| Change | Outbox | Projection | Total |
|---|---:|---:|---:|
| Queued | 1 | 10 | 11 |
| Started | 1 | 10 | 11 |
| Succeeded or failed | 1 | 12 | 13 |
| Queued again | 1 | 11 | 12 |
| Dropped after 30 days, once per job | 0 | 6 | 6 |

That is about 13 rows per change with the final delete spread over a job's four changes. The design allowed 25. At its planning figure of 400,000 changes a month, writes cost about $5.30 instead of $10.00, and the whole dashboard about $6.70 a month instead of $11.36. This is an estimate from local measurements, not observed traffic.

## Adding a job family

1. Give the admin job kind, message or queue a line in `registry.ts`.
2. If it has its own table: add triggers to a new migration of that database (copy the closest one in `*_job_outbox.sql`, named columns only), run `pnpm schema:snapshot`, and add an adapter to `sources.ts`.
3. If it has none: call `emitJob` where its state changes.
4. For Retry, give the adapter a `retry` spec that is in the Errors page's registry. For Cancel, set `cancel` and add its call to `CANCEL_SOURCES` in `actions.ts`.
5. Add a case to `apps/admin-api/test/jobs-dashboard-sources.test.ts`, which runs each source through its real triggers.
