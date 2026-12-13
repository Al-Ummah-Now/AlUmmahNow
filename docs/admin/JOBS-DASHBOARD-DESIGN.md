# Jobs across the videos admin

Design for review · 13 December 2026 · inventory at [a8e599a5f2](https://github.com/Al-Ummah-Now/AlUmmahNow/tree/a8e599a5f22b19ac3dced4d4df923ca6c8ca29f6) · no deployed changes

## Review the design locally

Run the normal admin development stack with `JOBS_DESIGN_PREVIEW=1` set on admin-web. Sign in with a local admin account and open [Operations → Jobs](http://localhost:3091/operations/jobs). The protected page checks tab access before loading [JobsPreview](../../apps/admin-web/src/app/(protected)/operations/jobs/JobsPreview.tsx). The flag works only under Next development. Production builds and development without the flag use the existing Jobs page.

The real AdminShell, Operations tabs, notifications, palette, preferences and account menu surround the preview. The captures use Fawanees and a local signed-in fixture. No authentication bypass ships with the page. The shared Arabic Operations introduction and resource labels use Arabic names.

1. Select the failed Captions count. Open The night sky, inspect the current log, expand Previous attempts, or download the record. Retry queues another fixture attempt and clears the old failure from the current log.
2. Filter by pipeline, status, channel or time. Open Gardens of Andalusia to cancel it, or confirm a bulk retry of the matching failures. Dead letters stay separate.
3. Append `?state=loading`, `?state=empty`, `?state=offline` or `?state=error` to inspect each state. Reload to reset the sample.

[Fixture records](../../apps/admin-web/src/app/(protected)/operations/jobs/jobs-fixtures.ts), day totals, charts and clock are synthetic. Progress advances locally. Retry and cancellation change only component state. Shell navigation and the Errors link use normal admin routes. Live joins, persistent filters, full pagination, access rules for individual producers and retention below describe the proposed implementation.

## Decision

Extend [Operations → Jobs](../../apps/admin-web/src/app/(protected)/operations/jobs/page.tsx) at `/operations/jobs`. Keep [queue infrastructure](./LIVE_OPS.md) at `/operations/queue` for backlog, delivery and retry metrics. A queue message can be a step, a continuation or a redelivery. The unit in Jobs is one operator-recognizable operation. An admin can find a stuck upload, see its last successful step, fix the cause and watch a safe retry without Cloudflare credentials.

Keep old `status`, `kind`, `targetKind` + `targetId` links, watchdog and permissions. Legacy filtered links retain their semantics, including failed-first where implicit. A fresh visit shows all work. Preserve the dedicated screens for deep controls. Jobs owns cross-pipeline triage, Errors owns unresolved causes, and the source owns execution. No new browser access to infrastructure APIs.

## Inventory at the base commit

Read the producer and consumer together. The deployment inventory is in [api-videos](../../apps/api-videos/wrangler.jsonc), [media](../../apps/media/wrangler.jsonc), [processor](../../apps/processor/wrangler.jsonc), [admin-api](../../apps/admin-api/wrangler.jsonc), [scheduler](../../apps/scheduler/wrangler.jsonc), [cost-monitor](../../apps/cost-monitor/wrangler.jsonc) and [status](../../apps/status/wrangler.jsonc). The dispatchers are [videos](../../apps/api-videos/src/index.ts), [media](../../apps/media/src/index.ts), [processor](../../apps/processor/src/index.ts) and [admin](../../apps/admin-api/src/index.ts). This covers server background work in this monorepo. Tools and auth are external producers. Client-only uploads are visible from the first server record. Release CI, local dev utilities, synchronous request handlers and individual cache writes are outside the dashboard.

Queue names below omit `al-ummah-now-` and environment suffixes unless written in full. `A` means `admin-jobs` → api-videos, SEARCH_DB `admin_jobs` + `admin_job_log`, queued → running ↔ retrying → succeeded / failed / cancelled. Paged work can go back to queued. `J` means today's `/operations/jobs`. `V` = `videos` → processor, `M` = `moderation` → processor, `T` = `transcode` → media, `P` = `processing-check` → api-videos. “Direct” means a real migration gap. For work without a durable job row the states describe observed phases, not a persisted enum.

**Errors key.** **Action** means a domain needs-action path exists, including admin-api's native action writes. **A** means the [admin-job final-failure handler](../../apps/api-videos/src/lib/admin/jobs.ts) or its explicit per-kind delegate. **DLQ** means a shared dead letter can surface in Errors, with no guarantee of a specific ticket for an acknowledged business failure. **Gap** means domain state, audit, server error or log only, or no terminal action verified. These are separate from normal exception reporting. Mixed coverage is called out per row.

### Media, language, Shorts and imports

| Work and source | Trigger / queue | Durable record and phases | Current admin | Errors today |
|---|---|---|---|---|
| [R2 transcode](../../apps/api-videos/src/lib/media/r2-delivery.ts), rendition delivery, retries and cancellations | T → [Transcoder DO / container](../../apps/media/src/jobs.ts), watchdog alarm. A for batch retry / cancel | Video R2 object, best-effort `media_jobs` keyed by video. queued / transcoding / ready / failed. DO running / stopping / waiting_retry / cancelled. Record infra restarts separately | /media, /media/delivery, /media/troubleshooting, J | Action on failure or stall. T dead letters need a sink |
| [Bunny processing loop](../../apps/api-videos/src/lib/processing/loop.ts), upload checks, reaper, recovery | P delayed checks, ten-minute and hourly safety nets, A processing.retry-all | R2 video upload status and processingIssue, search index. Pending / processing / ready / failed, stalled or needs_reupload | /media/processing, /media/stale-uploads | Processing flags, DLQ, gap for each failed check |
| R2 migration / estimate / verify / flip / Bunny removal, originals cleanup | P, ten-minute wake-up, A media.sweep-originals | `media_backfill_runs`, `media_backfill_items`, `media_bunny_removals`, `media_originals`. Estimating / estimated / running / paused / stopped_budget / done / cancelled / failed, removal scheduled / removing / removed | /media/backfill, J | Action for run/removal, A |
| Studio export, reprocess, MP4, thumbnail choices and HDR probes | T for render, MP4 and choices, P for scans, A repair-thumbnails | Studio export spec, heartbeat, output or failure in R2, `studio_reprocess_attempts` and video metadata. Queued / rendering / ready / failed | /media/processing, /media/thumbnails, /media/hdr, Studio | [Export action](../../apps/media/src/studio-render.ts), reprocess action, partial for derivatives |
| [Transcription and caption translation](../../apps/api-videos/src/lib/captions/jobs.ts) including automatic runs | T audio extraction → V CaptionJob or CaptionTranslate | `caption_jobs`, minute holds/ledger, spend. queued / waiting_budget / extracting / transcribing or translating / postprocessing / ready / failed / cancelled | /operations/caption-jobs, /captions-settings | Action for job and budget paths. A budget hold is waiting |
| Transcript claim, metadata/inline translation, admin fields, transcript search, Quran sync | V CaptionClaimTranscript, MetadataTranslate, TranscriptIndexSync, QuranContentSync. Some inline work is direct. Daily sync eligibility | R2 tracks, `metadata_translations`, `search_transcripts`, translation usage and settings. Claim / translate / index / retry / done or failed, no single job row | /translations, /captions-settings, /operations/indices | Action paths in [captions](../../apps/processor/src/captions), [transcripts](../../apps/processor/src/search/transcripts.ts) and [Quran sync](../../apps/processor/src/quran/sync.ts), partial elsewhere |
| [Short suggestion run](../../apps/api-videos/src/lib/shorts/suggestions.ts) | Optional caption child → T audio profile → V ShortsSuggest | `short_suggestion_runs` waiting_captions / waiting_audio / analyzing / ready / failed. `short_suggestions` are outputs. Profile failure may fall back to captions | Studio only at base | **Gap**. [Final analysis failure is acked](../../apps/processor/src/shorts/queue.ts) after refund. Thrown storage failures can reach DLQ |
| [Short extraction](../../apps/api-videos/src/lib/studio/shorts.ts) | T studio_export → upload processing | `short_extractions` + export R2. queued / rendering / processing / ready / failed / cancelled. Preserve source and result IDs | Studio only at base | Export Action, gap for enqueue and extraction-specific failures |
| [Audio tracks and supplied dubs](../../apps/api-videos/src/lib/audio-tracks/service.ts) | T audio_probe / audio_track → M review → T audio_package | R2 video tracks uploading / processing / ready / failed, review separate. Package queued / building / ready / failed. No independent synthetic dubbing queue found | /moderation/review, Studio | Action for audio failures. Rejection is a review outcome |
| [Tools import](../../packages/shared-types/src/admin-import.ts), sidecars, source sync and Takeout | `/api/admin/import/*` records client state, A import.attach / source-sync / takeout-match, child caption and media work | REPORTS_DB `import_batches`, `import_items` initiated / uploaded / failed, attachJobId. SEARCH_DB `import_sources`, `import_source_items`, `import_takeout_files` and A | /imports, /imports/[id], J | A/domain Action for server jobs. Gap for client failures. Never retry local bytes on the server |
| Move from YouTube, listing, copy, finalize, playlist and upkeep | `yt-import` → api-videos, hourly sweep | `yt_imports` listing / ready / importing / finished / cancelled / failed, `yt_import_items` and `yt_import_playlists` | Creator import flow, no dedicated admin job view | [Action](../../apps/api-videos/src/lib/youtube-import/jobs.ts) |
| Agent URL pull | `video-pull` and `video-pull-dlq` → api-videos | `video_pull_jobs` queued / pulling / done / failed, upload flag and refund | /operations/agents, troubleshooting | [Domain flag](../../apps/api-videos/src/lib/agents/pull.ts), gap for dedicated action. Never display the URL |
| [Duplicates](../../apps/api-videos/src/lib/duplicates/jobs.ts) | A duplicates.scan, playlist-remove, remove, bulk-remove, restore | A + `duplicate_scan_state`, evidence, groups, leases, removal and transfer journals. Scan / compare / apply / restore | /videos/duplicates, J | A. Human decision requests are separate |

### Publishing, communication and operations

| Work | Trigger / queue | Durable record and phases | Current admin | Errors today |
|---|---|---|---|---|
| Video, image, audio, live and appeal scans, AI text and metadata moderation | M ModerationScan, VideoReviewScan / Appeal, ImageReviewScan, T live review samples | `content_reviews`, `content_review_findings`, `moderation_signals` and item review. checking / in_review / approved / rejected / appealed / post_review | /moderation/review, /moderation/ai | DLQ, stuck-checking and human fallback. Gap on enqueue. Never count a policy rejection as a job fault |
| Review push and delayed escalation | `review-alerts` → processor | Review subscriptions and alert dedupe, queued / sent / skipped / failed | /review-alerts | DLQ for storage failures. [Device failures counted](../../apps/processor/src/review-alerts/consumer.ts) |
| Category suggestion / relabel | M or V and scheduled sweep | `category_suggestions`, `video_categories`. Done / retry / failed | /category-suggestions, /categories | DLQ, gap for handled outcomes |
| [Scheduled video publish](../../apps/scheduler/src/index.ts) | Direct minute cron + SchedulerLock DO, R2 rescheduling, V events after publish | R2 scheduled and failed records, due / publishing / rescheduled / published / failed or obsolete | /videos, /errors | [Action and retry](../../apps/scheduler/src/retry.ts). Cron is still the executor |
| Scheduled posts, premieres, live session polling, reminders, provider health | Direct minute tick in api-videos, V downstream fan-out | R2 posts and videos, `live_sessions`, `live_stream_metadata`, `media_provider_health`. Due / active / ended, healthy / unhealthy | /community, /live-streaming, /media/providers | Live/provider actions, partial cron errors |
| Social auto-post, delivery and webhooks | V SocialEvent / SocialDelivery, delayed retries | `social_rules`, `social_deliveries` queued / sending / sent / failed / blocked / cancelled, `social_webhook_deliveries` and `social_spend` | /social | [Action](../../apps/processor/src/social/consumer.ts) |
| [Release notes](../../apps/admin-api/src/lib/release-notes-index.ts) scan, backfill, index, announcement | Five-minute scan → `release-notes` and own DLQ → admin-api | `release_notes_jobs` queued / running / retrying / succeeded / failed, `release_notes_job_log`, `release_notes_backfill`, `release_notes` | /release-notes | Action keyed by job, registered retry, resolves on success |
| [App release manifests and attestations](../../apps/api-videos/src/lib/app-updates/run.ts) | Direct ten-minute eligibility tick, hourly index with catch-up | APP_CONFIG KV release index and health. Per repo success / deferred / failure / stale | /mobile-apps and /app-config are related settings | Action per rejected source/tag and stale index |
| [Cost collection](../../apps/cost-monitor/src/jobs.ts) | Hourly :10 and daily 03:30 UTC → `al-ummah-cost-jobs` and own -dlq | `collector_runs`, `cost_job_runs`, `cost_job_progress` queued / running / retrying / ok / skipped / failed. Hourly, daily, containers, Bunny, Resend, account, AI, plans | /operations, /costs | Action and resolution, cost-job retry |
| [Status probes](../../apps/status/src/run.ts), daily prune | Direct every 2 min, daily 03:40 UTC, notifications queued separately | STATUS_DB `component_state`, `daily`, incidents. Raw / confirmed degradation or outage / recovered | /status | Action by component for outages. Probe execution and measured health are independent |
| Status confirmation, incident fan-out, email and webhook delivery | `status-notify` → admin-api | STATUS_DB `subscribers`, `notifications`, `deliveries`. Pending / sent / failed | /status | Action with confirmation / delivery retry |
| Contact notify, acknowledgement, reply, newsletter confirm and issue, cost mail | [contact-mail](../../apps/admin-api/src/lib/contact-mail-queue.ts) → admin-api | `contact_messages`, `contact_notes`, `newsletter_deliveries`, `cost_alert_deliveries`. Queued / sent / sunk / failed by kind | /contact, /newsletter, /costs/alerts, /settings/emails | Action with domain retry and DLQ paths |
| Warnings, rejections, tier requests/changes, workflows, channel moves, safety mail, admin digests | Same contact-mail multiplexer, plus hourly admin notification pass and direct outage notifications | Source records, `admin_notification_email` and provider idempotency keys. Queued / delivered / suppressed / failed. No universal delivery table | /notifications, /approvals, /review-alerts, /settings/emails | Mixed domain actions and DLQ. Audit direct sends and ambiguous provider responses before retry |
| Auth moderation requests and account events | `auth-moderation-requests` + own -dlq → admin-api. `account-events` → api-videos | `auth_moderation_requests` delivery and sync, sending / sent / failed. `account_events_received` received / applied / ignored / failed | /auth-requests, /age-rules | Auth delivery audit and Retry, gap for Errors. Account [Action](../../apps/api-videos/src/lib/account-events/jobs.ts) |
| Error ingestion and retry by cause | `errors` + own -dlq → [ErrorsIngest](../../apps/admin-api/src/endpoints/errors/ErrorsIngest.ts) | `error_events`, `error_groups`, `error_actions`, versions. Receive / store / retry / discard invalid | /errors | Self-reporting through the same broken queue can loop. Needs an independent health marker |
| Shared dead letters | `dlq` → [processor](../../apps/processor/src/dlq/consumer.ts) | NOTIFICATIONS_DB `dead_letters` stored / replayed / expired | /errors | Action per dead letter, replay through the authorized handler only |

### Remaining families and recurring maintenance

Every A row below inherits its queue, table, phases, J and Errors **A** above. Grouping follows [the kind and permission registry](../../packages/shared-types/src/admin-content.ts). A batch is one expandable parent with separately actionable children. A human inbox item such as a pending approval is never counted as a running worker.

| Work | Queue / trigger | Additional state and stores | Current admin | Errors |
|---|---|---|---|---|
| Channel and user sync-holds, channel purge / transfer, video move / purge, playlist.add-videos, video.replace-caption-titles, profiles.restore-legacy and repair-emails, images.index-owners | A | `content_ownership`, `channel_transfer_locks`, `image_owners`, private R2 reports | J, channels, videos, playlists, legacy-profiles, profile-emails | A |
| user.delete-data, erase-media, erase-run, csam.contain, downloads.revoke, live.purge-streams, retention.purge-deleted | A, dedicated `run-erase` where bound in non-production. V ContactDataErase / ArchiveTitlesErase | `media_erase_targets`, `download_revocations`, `csam_cases`, `retention_purge_runs` and R2. Erasure stages and acknowledgements | J, /recently-deleted, /platform-settings, restricted case page | A, DLQ. Hide restricted work even in totals |
| Billing webhook, price sync, cancel, refund, reconcile. Support webhook, release, reconcile, payee sync, dispute deadline, dormant, payout plan / fund / send / status | A, scheduled reconciliations and provider callbacks | `billing_events`, subscriptions, payments, `support_events`, ledger, payees, payouts, disputes | J, /payments, support controls by role | Domain actions. Financial replay always needs source verification |
| Card and channel design publish, discovery.rank, analytics.lake-rebuild, help.sync, jobs.retry-failed | A, hourly ranking and analytics, wiki change check | R2 assets and analytics lake, discovery/search data, help index, parent progress | J, /discovery, /analytics, /help | A including kind-specific actions |
| Search rebuild-ownership / rebuild-admin-lists, repair-objects and reconcile, search sync, category reindex, IndexNow | A scheduled and on demand, V SearchIndexSync, direct IndexNow flush | `index_repairs`, `indexnow_pending`, `search_*` and ownership. Pending / indexed / tombstoned / retry | J, /operations/indices | A, DLQ or gap on direct path |
| Format classification, collection and published-date backfills, archive pseudonymisation, thumbnail/HDR scans, footprint passes, channel comment maintenance | P fan-out in [handleQueueBatch](../../apps/api-videos/src/index.ts) | Video/collection metadata, R2 archive, `privacy_footprints`, `channel_comments_index_state`. Cursor / next page / done / failed | /media/formats, /media/thumbnails, /media/hdr, /comments, no combined page | DLQ, comment-specific Action, mixed scan flags |
| Notifications, subscriber fan-out, push dispatch, ordinary video/channel/profile/comment/playlist/subscription/history events, watch-time and retention analytics | V → [message processor](../../apps/processor/src/messageProcessor.ts), R2 archive and lake | NOTIFICATIONS_DB, R2 history and rollups. Batch received / projected / delivered / skipped / retry. No row per view | /analytics, /operations/queue | DLQ and lake write Action. Project batches, link individual exceptions |
| Legacy rollup import, stalled post import, viewer-key purge, AI model slots, caption spend, notification, alert, moderation, tombstone, admin history, title, dedupe and DLQ retention | Processor hourly/daily direct tasks, V follow-ups | NOTIFICATIONS_DB, REPORTS_DB, SEARCH_DB, lake. Due / swept / partial / error | /operations, /platform-settings, no unified runs | Lake key Action, mixed server errors and gaps |
| Processing, account, reaper, job watchdog and backfill rescue. Entitlement expiry, agent usage, featured pins, public rendition revocation, upload and staging cleanup, subscription import, live metadata, QA run-user and test-library cleanup | api-videos direct ten-minute/hourly ticks with A, P and account-event follow-ups | Source tables, R2 staging, leases and run markers. Due / repaired / requeued / stale | J watchdog, /media, /tiers, /operations/agents | Mixed actions, sweep errors, DLQ on queued children |
| Delivery cost rollup, thumbnail shape audit, transfer recheck, live QoE/chat/event cleanup, rate limits, telemetry dedupe, channel invitations/activity, profile email report cleanup | api-videos daily direct tasks plus A and P where above | `delivery_cost_daily`, `live_qoe`, `channel_invites`, `channel_audit`, R2 reports and source records. Pass complete / flagged / failed | /costs, /media, /channels, /profile-emails | Domain flags or server errors. Gap for per-run failure |
| Workflow expiry, tier notifications, auth/invite sync, review ETA, domain checks, discovery writer, report metadata and child-safety notifications, guest counters | admin-api five-minute direct checks, auth/mail children | `workflow_requests`, `creator_invites`, `site_domain_checks`, `reports`, `child_safety_alerts`. Due / checked / expired / failed | /approvals, /sites, /moderation, /auth-requests | Mixed audit, delivery actions and gaps |
| Errors and soft-delete purge, stale pass recovery, report, case, notification, review and workflow retention, Errors sweep, capacity alerts, spend checks and weekly digest | admin-api hourly/daily/direct, A for videos purge, contact-mail | `retention_purge_runs`, `error_actions`, `ops_cost_alerts`, `ops_alerts`. Active / waiting on child / complete / failure | /platform-settings, /errors, /costs | Alert actions and gaps on executors |
| View/post counters, live QoE and admin event coalescing | WebSocket DO alarms | DO buffers and rollups. Pending flush / flushed / failed | /analytics/playback, /operations/do | Infrastructure health only. Expose failed flushes as bounded recovery work, never emit jobs for Jobs broadcasts |

### Queue contract and gaps to close

V, M, P, A, yt-import, account-events, review-alerts, contact-mail and status-notify have retry and shared `dlq` routing. The pull DLQ itself can spill into that queue. Cost, auth moderation, release notes and error ingest handle dedicated DLQs. **T declares `al-ummah-now-transcode-dlq` without a matching consumer in the checked-in bindings.** Confirm any external sink and add a terminal consumer if absent. Dead-letter consumers end in durable quarantine and an alert. Do not recursively enqueue a DLQ for a DLQ.

For the target architecture, cron and alarms wake or enqueue only. Move direct business work to typed messages on the owning queue or a maintenance queue with bounded retries, exponential delay, jitter, DLQ and a deterministic schedule-slot key. Keep publish deadlines separate from slow maintenance. Record enqueue failure in an outbox with a due index and a recovery sweep. Republish a missed slot once. Keep leases on the actual worker. Count skipped overlap as skipped. Long media tasks use durable checkpoints, a watchdog and fenced completion. A queue ack after a final domain failure requires a durable failure record and Errors action even when no transport retry remains. Route exhausted work to a terminal sink exactly once. A normal cancellation, policy decision or expected skip is not a breakdown.

## Review patterns and screen behavior

| Reference | Decision here |
|---|---|
| [GitHub Actions run logs](https://docs.github.com/en/actions/how-tos/monitor-workflows/use-workflow-run-logs) | Start from a run, expand one attempt and inspect the failed step. Include prior attempts in one export so operators need not collect multiple archives |
| [Vercel Runtime Logs](https://vercel.com/docs/logs/runtime) | Separate following live traffic from inspecting a bounded time range. Keep filters during investigation and localize every timestamp |
| [Mux asset events](https://www.mux.com/docs/core/listen-for-webhooks) | Show processing, playable, errored and subsequent derivative steps independently. Upload success alone cannot turn a transcode green |
| [Cloudflare Queues metrics](https://developers.cloudflare.com/queues/observability/metrics/) | Surface oldest wait beside depth. Keep transport volume and queue health one link away from business failures |

**Overview.** Use the deployed AdminShell and Operations sub-navigation, PageHeader, PriorityTabs, FilterForm, JobsTable, shared status chips, Help/Tip, LocalTime, EmptyState, FriendlyError and existing dialog/action patterns. Use the active theme tokens from [globals.css](../../apps/admin-web/src/app/globals.css), opaque background, surface, raised table head, focus outline, hairline borders and shadow. Use icon plus text with semantic chart colors. The preview follows the active site theme and the signed-in admin’s color mode.

- Global for the authorized environment. Show live connection and last successful refresh. Summary and matrix stay global while list filters change. First six active or troubled pipelines are pinned during inspection, with **All pipelines** to expand. Each count drills to the matching pipeline/state across all open and recent work, clearing incompatible filters. Explicit zero means observed zero. A missing adapter gets “Unavailable” with its last watermark.
- Running excludes waits. Queued means eligible and unclaimed. Backoff, budget, dependencies, capacity holds and future slots have reason and next eligible time under Waiting. A capacity-limited message already eligible counts as queued. Oldest wait is now minus the earliest eligible enqueue time. Failed and confirmed DLQ are disjoint current unresolved counts. A DLQ receipt supersedes the failed bucket for the same execution, even after the broker is drained. Infrastructure depth lives on Queue.
- Throughput = terminal executions in the trailing 24 hours, successful plus failed including dead letters, once per execution. Failure rate = failed executions / those completions. Exclude skips and cancellations. Retries within an execution do not inflate either number. A manual retry is a new execution. Keep 24 hourly samples, gap on missing data, dash on zero denominator. Hover/focus gives interval, numerator and denominator with a text equivalent.
- Spend today sums attributable usage since viewer-local midnight, including failed attempts. Use an IANA zone and actual day boundaries, including DST. Use caption job spend, priced container seconds, attributable AI units and social or mail delivery usage when known. Deduplicate by charge ID, attribute to the executing child once, exclude fixed and unattributable costs. Never add account totals to job costs. Mark estimate, partial, actual or unavailable, and show basis, as-of and Costs link. Cost collector is the meter, not a second bill. Preserve budget resets in their configured zone.

**List.** Filter by pipeline, state, channel ID via bounded autocomplete, and updated time (hour, day, week or custom). Support all open plus recent so long waits stay findable. URL parameters preserve context across refresh and Back. Default newest updated first with stable ID tie-break. Show item and channel, pipeline and step, state, current attempt number / known limit, latest safe log summary or reason, measured progress and timestamp. Never show a previous attempt's failure as the new reason. Display indeterminate activity when the provider gives no percentage. Hold row order while scrolling, focusing or reading detail. Offer “Show new jobs” to refresh the top. Leave a changed row anchored until refresh if its new state falls outside a filter.

**Detail.** Open `?job=<opaque-id>` in an end drawer, full screen on phones. Keep a linkable item, parent and child jobs, pipeline settings, reason, next safe step, source freshness, queue, next retry time, progress, estimated cost and Errors reference. Each entry in the timeline identifies execution, attempt, state, start, finish and duration. Show only the latest attempt's log initially. Previous attempt logs require an explicit click. Load more within an attempt. Follow the tail only at the bottom. Export every attempt, oldest first, including time, reason code, stage, charge and sanitized events, even when the user opened one attempt. A missing legacy segment is labeled as missing in both views.

**Actions.** Use the source's existing permission checks and the [Errors retry registry](../../apps/admin-api/src/lib/errors-actions.ts). Preview scope, side effects and extra spend. Retry a terminal and repeatable operation once with a new execution ID and fresh retry budget. Preserve the old one. Retry after cancellation only if the source explicitly permits it. For DLQ show Inspect in Errors, with replay only if the payload is valid, authorized, deduplicated and still current. Never offer arbitrary payload editing. For payments, irreversible sends, removals and already-published items require domain reconciliation first. No blind replay.

Cancel requests a cooperative stop. Fence late callbacks with the active lease and execution generation. Show Cancelling until confirmed, and the actual result if completion won the race. Never cancel data erasure or a transfer mid-flight. Explain unsupported actions. For **Retry all failed**, reuse [the existing flow](../../apps/admin-web/src/components/content/RetryAllFailed.tsx) across all filtered pages. Preview eligible count and skipped reasons with a cutoff, exclude DLQ, restricted, non-repeatable and bulk parents, reauthorize each item, then enqueue one traceable parent with bounded children. Show accepted, changed, skipped and failed counts and link to the parent. Audit actor, selector, decision and IDs. Confirmation is required even for one matching row.

**Shorts and reciprocal links.** Treat `feat/shorts-jobs-admin` as a sibling integration, not a dependency. Its branch still matched the base on inspection. Reserve `pipeline=shorts` with `kind=suggest|extract`, one row per run or extraction. Use the underlying run/extraction ID, source video and optional suggestion ID. Show caption waits, audio profile fallback, scored windows, allowance refund and the resulting clip in detail. Jump to the specialist page for scores and editorial review. `/operations/shorts-jobs` is a proposed destination until its route lands. That page links back to this exact filter and job. Share the envelope, actions and topic. Do not enqueue a second analyzer or charge the caption child again.

Use one route registry for Jobs ↔ caption jobs ↔ caption settings, media ↔ delivery / providers / backfill, imports ↔ batch / source, duplicates ↔ scan, review ↔ alerts, publishing ↔ video schedule, email ↔ templates, social ↔ rules, cost collection ↔ Costs / connections, status ↔ incident / recipients, release indexing ↔ release notes or mobile apps. Both directions preserve item scope and a validated local return path. Errors ↔ job uses the action key and ID. Hide destinations the role cannot open.

**Language and accessibility.** English and Arabic messages ship together. Use مرئي, المقاطع القصيرة and المهام. Mirror drawer, nav, arrows, alignment and focus order. Isolate IDs, codes and chronological charts. Use [LocalTime](../../apps/admin-web/src/components/LocalTime.tsx) with zone and UTC hover, focus and tap equivalent. Use [shared formatters](../../packages/shared-types/src/locale-format.ts) with formatStat/formatCompact for counts ≥ 1000, exact values in accessible text, Eastern Arabic digits and no Arabic grouping. Keep identifiers literal. Use logical CSS, 44px touch targets, captions for charts, keyboard-operable counts and row links, trapped dialog focus, Escape and focus return. Announce connection and action changes politely, never every heartbeat. Stack rows into labeled groups at phone widths, no horizontal table scroll. Put a jump to live jobs above the matrix.

| Situation | Response |
|---|---|
| Initial load | Stable skeleton, busy label, no zeroes or mutations |
| Empty / filtered out | Explain when work first appears or offer Clear filters. No failure icon |
| Socket lost / browser offline | Keep last good snapshot with timestamp and stale label, back off and allow Reconnect. Disable writes until a fresh authorized read |
| Partial failure / expired session | Keep healthy pipelines. Mark failed sources and unknown spend. On 401/403 clear protected data and subscriptions immediately |
| Load or action error | FriendlyError with reference and retry. Send shown errors through the browser reporter. On conflict refresh the changed job. Never imply a successful retry after a timeout |

## Data contract and bounded reads

**Proposal, no migration in this PR.** Add a versioned read model owned by admin-api, initially in REPORTS_DB with its own table prefix and retention. Source workers retain control. A server-side adapter per pipeline maps the native phases above, determines visibility, supplies safe links and translates commands to existing services. Register the adapter, status mapping, queue and terminal sink together. Require a registry test against Wrangler consumers, scheduled tasks, MessageType and every AdminJobKind before enabling a new pipeline.

```ts
type Job = {
  v: 1
  id: string                  // stable opaque ID for environment + pipeline + native operation
  pipeline: string
  kind: string
  sourceId: string            // safe reference, no object keys or payloads
  parentId?: string
  environment: string
  queue: string | null
  channelId?: string
  item?: { kind: string, id: string, parentId?: string }
  executionId: string         // changes on manual retry
  generation: number
  attemptId: string           // distinct within the execution
  attempt: number
  maxAttempts?: number
  revision: number            // monotonic producer version for this job
  state: 'queued' | 'waiting' | 'running' | 'retrying' | 'cancelling'
       | 'succeeded' | 'skipped' | 'failed' | 'dlq' | 'cancelled'
  phase: string
  reason?: { code: string, safeArgs: Record<string, string | number> }
  progress?: { done: number, total?: number, unit: string }
  createdAt: string           // UTC ISO 8601, as are all timestamps
  updatedAt: string
  eligibleAt?: string
  startedAt?: string
  heartbeatAt?: string
  nextRunAt?: string
  finishedAt?: string
  charge?: { id: string, microsUSD: number, basis: 'actual' | 'estimate', at: string }
  error?: { key: string, ref?: string }
  actions: Array<'retry' | 'cancel' | 'inspectDLQ' | 'export'>
}
```

Use stable logical IDs for cross-links, an execution for a manual run and a distinct attempt for each real try. One attempt can contain many queue steps. Store native run tokens as fences, since `admin_jobs.run_id` can change during claims. Derive a separate execution generation at create/manual retry. Distinguish delivery count and infra restarts from attempts. A transcode keyed only by video overwrites older work. Include the native job ID in its identity. A delayed delivery with the wrong generation may append a late diagnostic, never change the current result.

**Projection flow**

1. Write the source and a small transactional outbox together where supported. For R2, KV or DO state, persist an operation pointer and version with the source and enqueue from a durable intent. Repair missing events by checkpointed due-key reconciliation, without bucket scans on page load. Backfill open records first, then a bounded recent window. Label unknown legacy attempts and missing logs. Existing admin logs cap at 50 lines per job, so record future events before truncation.
2. Send a scrubbed envelope with `eventId, generation, revision, executionId, attemptId, seq, occurredAt` through a retrying projection queue and dedicated DLQ. Combine repeated progress events (at most one per 15 seconds per job or phase change). Always keep outcomes. Project high-volume fan-out and analytics per working batch, with a child for each independently retryable failure. No job per heartbeat, view, counter or projection write.
3. Atomically claim the unique event, update the head only on newer (generation, revision), append attempt/events, and adjust counts by the old/new state delta. Key completion facts by execution, charge facts by provider charge ID. Duplicate deliveries are no-ops. Late events can fill a missing log sequence. On a gap, fetch a bounded source snapshot and repair the watermark. Projection failure must never rerun the original business action.
4. After commit send a coalescible invalidation. Reconcile due or stale heads in pages of 100 per worker invocation with a cursor and a lease. Mark an adapter stale if two scheduled watermarks are missed. Raise one deduplicated infrastructure action via a separate health path when the projection or Errors consumer itself is failing. Keep a direct, protected health read for those two systems.

**Tables and query budget**

| Proposed table | Keys and access |
|---|---|
| `job_head` | PK id. Unique environment, pipeline, sourceId. Feed indexes start with environment and visibility partition, followed by each supported equality prefix and `updated_ms DESC, id DESC`. Use the eight combinations of pipeline/state/channel including none. Separate partial index on eligible queued jobs by partition, pipeline, eligible_ms, id. Parent and legacy target/kind lookups are scope-indexed |
| `job_attempt` and `job_event` | PK (job_id, generation, attempt_no) and (job_id, generation, attempt_no, seq). Unique producer event ID. Store sanitized event codes and bounded arguments. Preserve original UTC order and mark gaps. Keep execution summaries including terminal state and duration |
| `job_gauge`, `job_hour` and `job_cost_minute` | Scope + pipeline + state for current counts, scope + pipeline + UTC bucket for completions and spend. Keep sparse charge minutes for the two local-day edges. Hourly interiors cover DST. Maintain gauges on writes, indexed first eligible row per pipeline for oldest wait |
| `job_command` and `job_outbox` | Unique actor + idempotency key and command digest. Work index on (state, due_ms, id). Store expected execution and revision, outcome and audit pointer. Expiry index for bounded cleanup |

A scope is a disjoint visibility partition attached by the server. Authorize the pipeline, environment, data sensitivity and channel before consulting gauges, item labels or logs. Query only permitted partitions, cap the number per request and merge sorted streams. Reuse existing super-admin exclusions, review-only isolation, imports:manage, creators:manage for caption actions, ADMIN_JOB_PERMISSIONS and [Errors access](./QUEUES.md). Keep finance and case evidence in their original screens. No inferred access through an ID, event, export, count, search suggestion or setting link.

```sql
-- One prepared shape when all three filters are present. Omit unused
-- predicates and choose the matching index, never OR each with NULL.
SELECT id, updated_ms, state, phase, attempt_no, reason_code
FROM job_head
WHERE env = ? AND scope = ? AND pipeline = ? AND state = ? AND channel_id = ?
  AND updated_ms >= ? AND updated_ms < ?
  AND (updated_ms, id) < (?, ?)
ORDER BY updated_ms DESC, id DESC
LIMIT 51;
```

Default 50, maximum 100 plus sentinel. First page omits the cursor predicate. Opaque signed cursor binds filters, permissions, snapshot upper bound and last tuple. Revalidate on every page. Default 24 hours, custom ≤ 31 days within retention. Open-work query merges per-state indexed seeks with the recent window. Use finite adapter/partition batches, at most 32 pipeline rows per summary page and 24 hourly buckets per row. Resolve item labels with one bounded batch per source. No list-time union of raw stores, full counts, OFFSET, payload search, per-job log fetch or queue API calls. Test EXPLAIN QUERY PLAN and rows_read/written for every shape at skewed volumes. Measure index amplification before keeping all variants.

**Proposed admin-api routes** under `/api/ops/jobs`, returning the existing success/result envelope and a server watermark. Preserve the current content Jobs endpoints as compatibility clients.

| Method and suffix | Result or command |
|---|---|
| GET /summary?zone=… | Authorized matrix, gauges, 24 bins, actual/estimated coverage, oldest eligible timestamps and per-source lag. Validate zone, cache ≤ 5 seconds per identical scope and zone |
| GET /?pipeline=&state=&channelId=&from=&to=&cursor=&limit= | Job summaries with only current reason and safe latest event. Optional kind, targetKind + targetId, parentId. One batched current-page refresh |
| GET /:id | Authorized head, item, current events, related links and next allowed actions with disabled reasons |
| GET /:id/attempts and GET /:id/attempts/:attemptId/events?after= | 20 attempts or 100 ordered lines per page with a continuation. No history by default |
| GET /:id/export | Audited stream of all retained attempts with explicit gap markers, no current-page clipping. For large exports enqueue a private expiring artifact and reauthorize download |
| POST /:id/retry or /:id/cancel | Idempotency-Key + expected generation and revision. Check origin/CSRF and re-read source state. Return 202 with command and job IDs. Repeated identical key returns same result. 409 stale, 403 forbidden, 422 unsupported, 429 with Retry-After |
| POST /retry-failed/preview then /retry-failed | Server fixes filters, cutoff and actor. Materialize eligible (id,generation,revision) in bounded pages, asynchronous preview for large sets. Return short-lived signed selection, counts and exclusions. Confirm once and page the manifest with per-pipeline concurrency and spend checks |

**Logs and Errors.** Capture events as safe codes at the worker, allowlist arguments, truncate each field, strip addresses, filenames, query strings, credentials, transcripts, submitted content, raw provider bodies and stack traces. Never send payloads to the socket or use sampled platform logs as the only history. Retain all attempts for a retained job. Proposal is 30 days after terminal completion subject to stricter platform retention and erasure, with open work kept until handled. Delete in indexed batches and purge redacted artifacts on erasure. Audit views of restricted logs and every export.

Use [shared error reporting](../features/error-reporting.md). After enqueue failure or exhaustion, call reportNeedsAction once per stable domain key with item, job link, version and registered retry. Keep existing keys first, otherwise `job:<pipeline>:<id>`. Correlate the DLQ receipt to that action. Suppress duplicate generic tickets and preserve one cause with many affected items. Do not derive attempts from DLQ delivery count. A retry request leaves the action open. Resolve through resolveNeedsAction only on later canonical success or explicit validated remediation. Fence late failures with the action version. Emit reportServerError for handled exceptions. Keep source-specific restrictions on replay.

## Live transport and budget

Reuse [the shared client](../../apps/admin-web/src/lib/live/admin-live-client.ts), [useAdminLive](../../apps/admin-web/src/lib/live/useAdminLive.ts), [topic contract](../../packages/shared-types/src/admin-live.ts), [hibernating socket](../../apps/websocket-server/src/websocket.ts) and [one-second coalescer](../../apps/websocket-server/src/admin-coalescer.ts). One connection per admin tab already handles other topics. No second streaming service or open-tab timer polling under healthy conditions.

- Subscribe and buffer before the initial read, then refresh once on first live and after reconnect. Publish via publishAdminLiveFor on jobs or restricted. For fully shared records a hint can carry `{kind:"job",key:"job:<id>",id,revision}`. For finer permissions publish only a generic authorized partition invalidation or rely on protected catch-up. No log text or sensitive identifiers on a broader topic.
- Coalesce to one summary + visible-page refresh at most every five seconds while dirty. Debounce focused detail separately, one request in flight, fetch only newer lines for that attempt. Discard stale revisions. A resync flag, missing sequence, permission change or reconnect requires a new snapshot. A hint is never proof that a mutation committed. Do not stream history.
- Pause background reads when hidden. On disconnect poll only visible tabs after 5, 10, 20, 40, then 60 seconds with jitter, stop while offline, catch up immediately on visibility or restored connection. Drive this from the existing hook with a changing poll interval. Show the last authoritative as-of time. Do not create parallel loops in child components.

**Incremental monthly estimate in USD.** No production measurements were taken. Size a small team at five viewers × two hours/day × 30 days, 100,000 logical operations/month × four projected changes, with the platform already on Workers Paid. This is a planning scenario, not observed traffic. Price all units as if shared included quotas were consumed. Exclude underlying transcoding, mail and AI already billed to the platform.

| Driver | Assumption and arithmetic | Increment |
|---|---|---:|
| [Durable Object requests and duration](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 400k pushes × 3 effective calls including fan-out and alarms × $0.15/M. At 50 ms active per call × 0.125 GB = 7,500 GB-s × $12.50/M. Outgoing frames free, idle hibernation excluded | $0.274 |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/) | 216k dirty refresh cycles at 5 s × 2 reads + 400k publishes + allowance for 68k detail/catch-up calls = 900k calls × ($0.30/M + 5 CPU ms × $0.02/M ms) | $0.36 |
| [D1 reads](https://developers.cloudflare.com/d1/platform/pricing/) | 500k reads × mean 500 rows including hourly summaries = 250M rows × $0.001/M | $0.25 |
| [Projection queue](https://developers.cloudflare.com/queues/platform/pricing/) | 400k messages below 64 KB × write, read, delete × $0.40/M, before retries | $0.48 |
| D1 writes including indexes | Model 25 billed row writes per transition including logs, outbox, counters and cleanup amortized. 10M × $1/M | $10.00 |

**About $0.88/month for live delivery and reads, $11.36/month including projection at assumed overage rates**, roughly 2.3% of the $500 whole-platform ceiling. Existing paid allowances can absorb some or all of this. This is neither a quota reservation nor an upper bound. Add storage above allowance, DO coalescer storage operations, outlier fan-out, retries and extra retention using actual telemetry. For example another 1 GB-month of D1 above allowance adds $0.75. Recheck at 10× load, where projection writes alone could reach $100. Prefer batch projection and fewer updated indexes before cutting failure history. Compare with five-second polling during the same 300 viewer-hours, which spends 216k cycles even when nothing changes. Reuse the socket for lower idle load and catch-up semantics.

## Rollout gates

1. Shadow-read existing A, captions, media and both Shorts kinds. Compare gauges to source samples. Verify old deep links, stale detection and zero restricted leakage. Register remaining adapters and terminal sinks before claiming full coverage.
2. Exercise duplicate, lost and out-of-order deliveries, enqueue failures, continuation vs retry, cancelled jobs with late success, DLQ receipts, exhausted ingestion and source deletion. Verify exactly one actionable cause and no double charge. Verify all attempts survive retry and export beyond 50 lines.
3. Test scoped bulk actions across multiple pages, two operators racing, reauthentication, stale grants and incomplete sources. Simulate socket loss, reconnect during an attempt change, hidden tabs, 429, offline and a missing adapter. Review indexed plans, D1 writes per transition and fan-out costs on fixtures before enabling writes.
4. Review dark and light at desktop and phone widths, both directions, zoom, long Arabic reasons, keyboard navigation, screen-reader status announcements, compact numbers, DST and UTC comparisons. Roll out read-only first and enable each safe action by adapter. Rollback disables projection readers and new commands, leaving the current queues and specialist pages intact.

## Owner decisions

1. Is 30 days after completion sufficient for sanitized logs and exports, with earlier erasure where required?
2. Should the first bulk retry release cover all explicitly repeatable, authorized pipelines or stay within a single selected pipeline until cost and duplicate-delivery data are available?
