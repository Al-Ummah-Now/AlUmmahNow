# Shorts jobs in the videos admin

Operations › **Shorts jobs** (`/operations/shorts-jobs`) shows the two Shorts pipelines in one
place: Short suggestion runs (wiki AUN-SHORTS-SUGGEST, table `short_suggestion_runs`) and Shorts
exports (wiki AUN-SHORTS-EXTRACT, table `short_extractions`). Admins see every job's state,
reason, timings, cost and log, and can Retry or Cancel a job, without needing Cloudflare access.

## The page

- **Range.** The last day, 7, 30 or 90 days, or a custom first and last day (UTC days, up to 92
  days). The numbers and the list both use the range. The allowances always show the current month.
- **Short suggestions.** For the range: runs (on a press, automatic, still working), success rate
  (ready ÷ ready + failed; cancelled runs are not failures), the usual (median) and average time to
  ready, AI cost, minutes of video read, suggestions per run, the share of suggestions made into
  Shorts, and failures by reason. AI cost is the `shorts_suggest` row of REPORTS_DB
  `ai_usage_daily` summed over the range, the same rows as Costs › AI spend (what Cloudflare
  measured). Under it, the runs' own neurons at the Workers AI list price (`CF_METERS` in
  shared-types `cost-billing.ts`, the price list Costs bills with), so a gap between the two shows.
- **Shorts exports.** Made, failed, working, cancelled, success rate, usual and average time,
  failures by reason, and how many came from a suggestion.
- **This month's allowances.** The creators who used the most this month: suggestion hours (on a
  press and automatic) against their tier's limits, and Shorts made against the tier's monthly
  Shorts. The limits are edited on Tiers › Limits.
- **Switches.** When `shortsSuggest`, `shortsSuggestAuto` or `shortsExtract` is off, a notice links
  to its row on the Features page.
- **List.** One kind at a time (suggestions or exports), by state (Working, Failed, Ready,
  Cancelled, All) with counts, filtered by channel id, newest first, 50 per page (keyset on
  `created_at DESC, id DESC`). Each row shows the state, the reason, the **last log line of the
  current attempt** (left out when it is the failure the reason already says), the attempt ("AI not
  started" for a run that never reached the model), and the cost or the Short made.
- **A job's page** (`/operations/shorts-jobs/runs/<id>`, `/operations/shorts-jobs/extracts/<id>`):
  everything about the job, the log of its current attempt (newest first), and **Earlier attempts** in a side
  panel (owner rule 2026-11-28: lists show the current attempt only). A run shows its model,
  instruction (prompt) version, transcript source, linked captions job, minutes read and counted,
  suggestions made, still listed and used, and its neurons and cost. An export shows its part of
  the video, attempts, the render left by the media worker, the Short and the month it counted in.
- **Related settings** link the page with the three feature switches, Tiers › Limits and Costs ›
  AI spend, both ways (`apps/admin-web/src/lib/settings-relations.ts`). The Short suggestions row of
  Costs › AI spend links to the page.

Every admin reads the page. Retry and Cancel need `creators:manage`; admin-api audits them
(`content:shorts-job:<suggest|extract>:<id>`). Times use the shared local-time formatter with the
zone and the UTC time on hover; numbers and money use the shared locale formatters.

## Retry and Cancel

| Job | Retry | Cancel |
|---|---|---|
| Suggestion run | Only a failed run that is still the newest run of its video. It starts a new **round** (`round + 1`, `attempt 0`) that is free (`charge = 0`, the creator's hours are not used again), refreshes the transcript and queues the analysis again, or waits for subtitles. A second click answers `already_running`. Refused: `run_not_failed` 409, `newer_run` 404, `video_gone` 404, `needs_captions` 409. | A working run fails with reason `cancelled`, its counted minutes go back to the creator, and it is never flagged on the Errors page. |
| Export | Only a failed export whose video is still there; the owner's monthly Shorts are checked again. It is queued for the media worker again (`attempts + 1`). A second click answers `already_running`. | A working export is cancelled, the render's failure marker stops the media worker, and an orphaned Short draft is deleted. |

Both go through the same idempotent code as the creator's own Retry (`requeueFailedExtraction`,
the run's conditional `UPDATE … WHERE status = 'failed'`).

## Logs

`shorts_job_log` (search migration 0159) keeps up to 100 lines per job (`job_kind`, `job_id`,
`round`, `attempt`, `at`, `event`, `detail`, `actor_id`); older lines are pruned on insert. `event`
is a code (`created`, `waiting_captions`, `waiting_audio`, `audio_ready`, `audio_failed`, `queued`,
`attempt_started`, `windows_failed`, `retry_scheduled`, `rendering`, `rendered`, `processing`,
`ready`, `failed`, `cancelled`, `retried`) and `detail` a reason code or a short fact, never a raw
error or personal data. api-videos writes the lines it sees (create, captions, audio, Retry, Cancel,
the export's state changes as Studio polls it); the processor writes the analysis attempts
(`attempt_started`, `windows_failed`, `retry_scheduled`, `failed`, `ready`, and `queued` with
`continued` when a long analysis goes on in the next queue run).

## Long videos

The analysis makes one model call per 10 minutes of video, four side by side, each with a limit of
2 minutes. The runtime ends a queue run after 15 minutes without a word, and other messages of the
batch share that time, so no call starts after 5 minutes of a run: the analysis then goes on as a
new message (at most 20 times). Finished parts are kept in MEDIA_PRIVATE at
`shorts-audio/<videoId>/progress-<runId>.json` (`review/progress.ts`, shared with the video review),
so no part is paid for twice, also after a retry. The file is deleted when the run ends. The day's
cap applies to new analyses; one that has begun is finished.

An export moves on only when Studio polls it (`getShortExtraction`): the hand-off to
`publishRenderedDraft` needs the channel's context. The admin page reads the media worker's render
directly and says "Cut, waiting for Studio" for a ready render; opening the job page marks a render
that failed or went missing as failed (`render_failed`), so it can be retried.

## Errors page

A job that gives up is reported with `reportNeedsAction` and a Retry spec registered in
`apps/admin-api/src/lib/errors-actions.ts` (`SERVICE_RETRIES['api-videos']`, Retry needs
`creators:manage`):

| Key | When | Retry |
|---|---|---|
| `short-suggest:<runId>` | A run failed for a reason someone can act on (not `cancelled`, `no_transcript` or `video_gone`), on the processor's last attempt or in api-videos (captions failed, audio, queue) | `POST /internal/shorts/runs/retry` `{ runId }` |
| `short-extract:<extractId>` | An export failed (not for the creator's own limits: `draft_limit_reached`, `upgrade_required`, `too_many_running`, nor `cancelled`) | `POST /internal/shorts/extracts/retry` `{ extractId }` |

A later success resolves the item (`short-extract:<id>` and the media worker's own
`studio-export:<id>` together). A retry of a job that is gone (`run_not_found`, `video_gone`,
`newer_run`, `extraction_not_found`) answers 404, which dismisses the item.

## API

admin-api (`apps/admin-api/src/routers/content.router.ts`, under `/api/content`):

- `GET /shorts/summary?from&to`: the numbers, plus `aiSpend` from REPORTS_DB.
- `GET /shorts/jobs?kind&state&channel&limit&cursor&from&to`: the list with tab counts.
- `GET /shorts/:kind/:id` (`runs` | `extracts`): a job with the current round's log.
- `GET /shorts/:kind/:id/log`: every kept line.
- `POST /shorts/:kind/:id/retry`, `POST /shorts/:kind/:id/cancel`: `creators:manage`, audited.

They call api-videos `/internal/admin/shorts/*` (`apps/api-videos/src/routers/admin.router.ts`,
`src/lib/shorts/adminJobs.ts`). Every query is bounded by the range and reads the indexes of
migration 0159 (`created_at`, `status`, `channel_id`, `counted_month`).

## Tests

- api-videos: `test/shorts-jobs-admin.spec.ts` (numbers, list, keyset, run Retry/Cancel, the
  Errors page item and its Retry route), `test/studio-shorts.spec.ts` (exports).
- processor: `src/__tests__/shorts-suggest.test.ts` (attempts, log, Errors page item, resolve).
- admin-api: `test/content-endpoints.test.ts` (proxies, permissions, audit, AI spend),
  `test/errors.test.ts` (Retry paths and permission).
- admin-web: `test/shorts-jobs.test.ts` (the view, en and ar), `e2e/36-shorts-jobs.spec.ts` (the
  page on the local stack with seeded runs and exports).
