# GDPR compliance: data inventory, legal basis, retention, data subject rights

Status: implemented in Story 1.3 (`docs/stories/1-3-gdpr-compliance.md`). This page records the
engineering facts a privacy review needs. Items marked **Decision needed** are proposed defaults
that product/legal should confirm.

## 1. Who holds what

| System | What it stores | Controller-side owner |
|---|---|---|
| AlUmmahNowAuth (separate service) | Sign-in account: email, password hash, sessions, multi-account links | Auth service. Not part of this repo. Managed at the account app (`profile.auth.<env>.alummahnow.net`) |
| api-videos (R2) | Profiles, channels, videos, comments, reactions, subscriptions, watch history, community content, playlists, templates, reports | This repo |
| processor (R2 + D1) | Pseudonymised event archive (`al-ummah-now-messages`, §3), aggregated rollups, D1 moderation reports, archive pseudonym secrets (`archive_subjects`) | This repo |
| websocket-server (Durable Object, memory only) | Presence: the open sockets of a signed-in user; gone when the socket closes | This repo |
| Browser (web app) | Preferences, consent cookie, encrypted on-device watch progress | This repo |
| Bunny.net | Video files, thumbnails, avatars, community images | Processor (sub-processor) |
| Cloudflare | Hosting, Workers logs, Turnstile bot checks (§3) | Processor (sub-processor) |

## 2. Server-side data inventory (api-videos R2)

| Bucket / key | Personal data | Legal basis (Art. 6) | Retention |
|---|---|---|---|
| `profiles/{userId}` | Name, email copy, avatar/cover URLs, `subscribedTo[]`, legacy `watchHistory[]` (max 1000), `privacyConsent` (consent audit trail, last 50 decisions) | Contract (b): providing the account | Until erasure request or account closure |
| `channels/{channelId}` | Channel profile owned by `userId`, email copy, `subscriptions[]` entries naming subscriber user ids | Contract (b) | Until erasure / channel deletion |
| `channel_sections/{channelId}/...`, `channel_tabs/channel-tabs/{channelId}` | Channel layout | Contract (b) | With the channel |
| `videos/{videoId}` | Owner `userId`; embedded `comments[]`, `likes[]`, `dislikes[]` with user ids and comment text | Contract (b) | Until erasure / video deletion |
| `watch_history/{userId}:{videoId}` | What a user watched, when, how far | Contract (b): history and resume feature, user-controlled (clear/remove in Watch History) | **18 months after last watched** (enforced daily) |
| `admin-backups`: `profile-emails/` (admin check of profile emails, lib/admin/profile-email-reports.ts) | Email stored on a profile or channel and the account's, by user id; super admins only | Legitimate interest (f): correct account data | **30 days** (enforced daily); deleted with the account |
| `global-settings`: `ops/upload-reaper/audit/` (index `ops/upload-reaper/by-owner/{userId}/...`, `lib/uploads/delete-history.ts`) | Copy of the record of a stale upload that was deleted, with its owner's id | Legitimate interest (f): bringing back an upload deleted by mistake | The copy is deleted with the account; that something was deleted, when and why stays. A copy a takedown needs is kept until no case needs it |
| `admin-backups`: `legacy-restore/{jobId}/{userId}/{etag}.json` (pointer index `legacy-restore/by-user/{userId}/...`, `lib/admin/legacy-restore.ts`) | Pre-change copy of a profile written before the legacy profile restore job fills empty fields | Legitimate interest (f): safe rollback of admin data repairs | Deleted with the account (**Decision needed:** confirm bucket lifecycle expiry) |
| `community_posts/posts/...`, `comments/...`, `likes/{postId}/{userId}.json`, `votes/{postId}/{userId}.json`, `comment-likes/...` | Posts, comments, likes, poll votes | Contract (b) | Until erasure / content deletion |
| `playlists/{playlistId}` | Owner `userId` | Contract (b) | Until erasure |
| `upload-defaults/{userId}/...` | Upload templates | Contract (b) | Until erasure |
| `media-private/studio/{userId}/...` | Studio brand kit and shared assets (institution mode) | Contract (b) | Until erasure |
| `media-private/staging/{videoId}/...` | Renditions pre-encoded in desktop Studio, until the transcode verifies them | Contract (b) | Deleted when the transcode ends; unused after 48 h |
| `subtitles/{videoId}/on-device/{versionId}.json` (`{lang}.json` from older apps) | A transcript made on the creator's computer, until it becomes a caption version | Contract (b) | Deleted once taken in; with the video |
| `subtitles/{videoId}/versions/**`, search D1 `caption_versions` | Caption versions: their text; the ids of who made, edited and published them are in `caption_versions` only, and the export lists those versions | Contract (b) | With the video; a person's id is removed when their account is erased |
| `reports/report:{entityId}:{reportId}:{reporterId}` | Who reported what | Legitimate interest (f): platform safety and moderation history | Kept; reporter identity removed on erasure. The export (Art. 15) has each report as it was sent, its outcome and the date of the decision (`/internal/report-outcomes`); never who decided, notes, or the other party's data |
| D1 notifications DB `notification_settings`, `notification_email_prefs`, `notification_seen` | Category switches, email preferences, when the user last opened the notification menu (the bell's badge) | Contract (b) | Until erasure; exported (`notificationState`) and erased with the account |
| D1 notifications DB `channel_subscribers.visited_at`, `subscription_feed_visits` | When the user last opened each subscribed channel and the Subscriptions page (which videos are new to them) | Contract (b) | Until the user unsubscribes, or erasure; exported (`subscriptions`, `notificationState`) and erased with the account |
| D1 notifications DB `notifications` (wiki AUN-D1-SCALING D1-2) | The user's notification inbox (who did what, on which video or channel) | Contract (b) | Read notifications 30 days and unread ones 90 days. Each inbox keeps at most its newest 500 read and 1,000 unread rows. Erased with the account |
| D1 search DB `live_chat_messages`; notifications DB `live_reminders` (wiki E17) | Live chat messages the person wrote; streams they asked to be reminded of | Contract (b) | Published messages stay beside the recording until it or the account is deleted, held and removed ones 30 days; reminders until the stream or account is deleted. Exported (`liveChatMessages`, `liveReminders`) and erased with the account |
| D1 search DB `viewer_not_interested` (Epic 29.11) | Videos the person asked not to be suggested, and when | Contract (b): the viewer's own choice about their suggestions | Until they undo it (Settings › Not interested) or the account is erased; at most the newest 500. Exported (`notInterested`) and erased with the account |
| KV `RATE_LIMIT_KV` `rate_limit:{op}:{userId}` | Counters | Legitimate interest (f): abuse prevention | ~25 h TTL |
| D1 search DB `upload_rate_windows` | How often a person did a limited action (uploads, comments, posts) in the current minute, hour or day; when a channel's owner was last told that they subscribed | Legitimate interest (f): abuse prevention | Counters 2 days, the notice's time 30 days. Erased with the account |
| KV `TUS_SESSIONS` | Upload session to user mapping | Contract (b) | 1 h TTL |

### Special-category data (Art. 9)

On a religious-content platform, viewing history and subscriptions can reveal religious or
philosophical beliefs. This drives three design choices: watch history has a bounded
retention period, on-device watch progress is encrypted, and analytics/experiments need
explicit opt-in consent. **Decision needed:** legal should confirm whether the account-level
history feature needs explicit Art. 9(2)(a) consent at sign-up, beyond the contract basis
used today.

## 3. Event archive, analytics and logs

| Data | Personal data | Legal basis | Retention |
|---|---|---|---|
| Processor archive `al-ummah-now-messages/{YYYY-MM-DD}T...` (production: every queue message, one object per queue batch, or its own when it carries a creator's title: views, likes, comments, reports, analytics beacons; QA/stage: client analytics only) | Pseudonyms only (`ps_…`, see below): no raw user id, no free text, no user agent, no email; referrers as host only | Legitimate interest (f): abuse investigation, statistics, replay | **13 months** (enforced daily by the api-videos cron); unlinkable from the person at once on erasure |
| Copies of channel section and tab messages, same bucket: `channel-sections/{YYYY}/{MM}/{DD}/...`, `channel-tabs/{YYYY}/{MM}/{DD}/...` | Pseudonyms only, like the archive above | Legitimate interest (f): statistics | **13 months** (enforced daily) |
| Channel section and tab events, same bucket: `analytics/sections/{creation,updates,deletions,reorders,views}/...`, `analytics/tabs/{creation,updates,deletions,reorders,popularity,sessions}/...` | No person id: one object per event, with channel, section or tab id, a tab's name and the time | Legitimate interest (f): statistics | **13 months** (enforced daily). Nothing reads them |
| Aggregated rollups `analytics/rollups/...` | None (counts per video/channel/month) | n/a | Kept: Studio analytics reads them |
| A/B experiment events, web vitals, player QoS (`/api/analytics/ab-test`, `/api/analytics/performance`) | Pseudonymous ids, user agent, page path | **Consent (a)** | Archive retention (13 months) |
| Retention buckets and traffic sources (`analytics_daily` counters `retention_start`, `retention`, `traffic`, `external_host`) | None once rolled up: counts and hostnames. The queue message carries a random per-playback id, held only in the archive above | **Consent (a)**: sent only with analytics consent. Without it a view counts as `unknown` | Kept as aggregates; archive retention for the message |
| Anonymous view count (`/api/analytics/video` "ready" event) | None (video id only) | Legitimate interest (f): public view counters | n/a |
| D1 `reports` (`reporter_id`) | Reporter id | Legitimate interest (f) | Kept; reporter anonymised on erasure |
| D1 `reports` sent without an account (`/report`) | None: no name, email, address or identifier (`reporter_id` is `guest`) | Legitimate interest (f): platform safety | **1 year** after the decision (enforced daily) |
| D1 `guest_report_limits` | None readable: keyed hashes of the day and the network prefix | Legitimate interest (f): abuse prevention | Within 2 days (enforced every 5 minutes) |
| R2 evidence store `reports/<type>/<id>/` and D1 `child_safety_alerts`: the sealed records of an item reported for child safety (super admins only, every download logged) | The item's record and its owner's profile record as they were | Legal obligation (c): child protection | **At least 1 year** after the last report about the item is decided, and while a case about it is open (enforced daily). Exempt from account erasure for that time (Art. 17(3)(b)) |
| Cloudflare Workers logs (observability) | User ids and paths in structured logs | Legitimate interest (f): operations, security | Cloudflare plan default (3-7 days). **Decision needed:** confirm the plan's log retention and add it to the privacy notice |
| Security event logs (`/api/security/events`, `/api/security/csp-report`) | Path (no query), event type | Legitimate interest (f): security | Same as Workers logs |
| Cloudflare Turnstile bot check (sign-up, password reset / email code, sign-in after 3 failed attempts, Contact us, reports, an account's first comment or post; `docs/features/bot-protection.md`) | Cloudflare processes the visitor's IP address and browser signals to issue a one-time token; we send that token and the client IP to Cloudflare's `siteverify` and store neither. No cookie is set for this by us; Turnstile does not use the data for ads | Legitimate interest (f): preventing spam, fake accounts and credential abuse | Nothing kept by us. Cloudflare's own handling: Turnstile privacy addendum (cloudflare.com/turnstile-privacy-policy) |
| "Passed the check" marker (api-videos KV `HUMAN_VERIFIED`, key `h:<user id>`) | Account id only | Legitimate interest (f): ask a person only once | **180 days** (KV expiry). It holds nothing but the id and expires on its own, so erasure does not need to touch it |
| Abuse counters (Analytics Engine `al_ummah_now_abuse[_stage|_qa]`) | None: app, endpoint, outcome, environment counts | n/a | Analytics Engine retention (3 months) |
| Ads shown and opened (Analytics Engine `al_ummah_now_ads[_stage|_qa]`) | None: ad, place, platform, language, shown or opened. The address is a limiter's key for a minute and is not kept | n/a | Analytics Engine retention (3 months) |
| Ads, daily totals (D1 search `ad_daily_totals`) and days with unusual counts (D1 reports `site_settings_log`) | None: day, ad, place, platform, language and how many | n/a | Kept with the campaign, for its results and the sponsor's report |
| Rate-limit counters (Workers Rate Limiting) | User id or IP as a counter key, in Cloudflare memory only | Legitimate interest (f): abuse prevention | 60 seconds |

**How the archive is pseudonymised (#1177).** The processor scrubs every message before it
writes it (`@al-ummah/shared-types` `archive-privacy.ts`, processor `lib/archive-record.ts`).
The same rules apply to the copies it keeps under `channel-sections/` and `channel-tabs/`.

- **User ids become pseudonyms.** This covers person-id fields (`userId`, `viewerId`,
  `reporterId`, `actor.userId`, `videoOwnerId`, …) and any `usr_…` value anywhere. The pseudonym
  is `ps_` plus HMAC-SHA-256 of the id under a random 256-bit secret kept for that person. The
  secrets live in processor D1 `archive_subjects` (notifications DB), keyed by SHA-256 of the id,
  so that table holds no raw id either.
- **Free text, contact and device details are dropped.** This covers report descriptions,
  comment, post and message text, notes, search queries, names, emails, phone numbers, IP
  addresses and user agents. An email inside any other string becomes `[email]`.
- **Links are trimmed.** Referrers keep only their host; URLs and paths lose their query and
  fragment.
- **Each archived object is stamped** `privacy: pseudonymised-v1`, in its body and in its R2
  custom metadata.

**Erasure.** The `UserDataErased` step clears the person's secret and stamps `erased_at`. From
then on their archived pseudonyms cannot be tied back to them by anyone, including us. Any later
message about the account archives `deleted-user` instead of a new pseudonym. Erasure messages
(`UserDataErased`, `ContactDataErase`) are archived with `deleted-user` in place of the id they
erase. The 13-month retention period still removes the entries themselves.

**Titles (#1254).** The archive keeps public titles and channel names (`title`, `videoTitle`,
`streamTitle`, `channelName_<lang>`, …). An erased creator's become placeholders:
- Each titled entry is indexed under its owners (owner/creator/author/actor/recipient keys and the
  payload's own `userId`, never viewers) in notifications D1 `archive_title_refs`: the owner's
  `archive_subjects` hash and the R2 key, no raw id. Rows expire with the archive (400 days).
- `UserDataErased` queues `ArchiveTitlesErase` (payload: the subject hash). Each delivery rewrites
  50 entries with `erased video` / `erased channel` / `erased playlist` and deletes their rows.
- An owner erased before a message arrives gets the placeholders at write time.
- Entries from before the index: `archive-privacy-rewrite.ts start --titles` links each titled
  entry to the current owner of the content it names, or writes placeholders when the content is gone.

**Admin history (#1253).** `admin_deletions` and `admin_jobs` (search D1) are kept **2 years**
(processor daily cron). Erasure keeps the records and scrubs the account: its content's titles
become `erased <kind>`, its account row's title `erased user`, and every id naming it
(owner, deleted by, purge requested by, job actor, finished-job target, params, result)
`deleted-user`. Jobs list the accounts they name in `admin_job_users`, so the erasure never scans.

**Dead letters and late writes (#1255).** Processor `dead_letters` keep hashed user ids
(`uh_` + SHA-256) in the body and failure reason and expire after 30 days; hashed rows cannot be
replayed. Erasure steps keep the raw id so a failed erasure can still finish. The erasure writes a
30-day tombstone (reports D1 `erased_users`, SHA-256 of the id): error reports that arrive later are
stored as `deleted-user` without identifying extra keys.

**Entries written before pseudonymisation** were rewritten once by api-videos
`lib/archivePrivacyRewrite.ts` (`scripts/release/archive-privacy-rewrite.ts`: dry run, then
apply; QA, then stage, then production).
- Their ids became pseudonyms under a key that existed only for that run and was deleted when
  the run finished. Those entries are consistent among themselves but lead to nobody.
- Free text was dropped by the same rules.
- The per-person tab metric copies (`analytics/tabs/user-behavior/<userId>/…`) were deleted.

The local E2E leftover check stays strict on the archive. A run's ids found there would mean
the pseudonymisation broke.

## 4. Browser storage

All keys are listed in `apps/web/src/lib/privacy/local-data.ts` (`LOCAL_DATA_INVENTORY`).

| Key | Class | Purpose | Retention | Protection |
|---|---|---|---|---|
| `aun_consent` cookie | Strictly necessary | Records the consent choice (`v1.a?.e?.p?.<ts>`) | 6 months, then the banner asks again | First-party, SameSite=Lax, Secure on https |
| `aun_open_in_app` cookie | Preference | The visitor closed the "Open in app" bar on an Android phone; its only value is `closed` | 90 days | First-party, SameSite=Lax, Secure on https |
| `aun.enc.watchProgress` | Personal | Resume playback for signed-out viewers | 90 days, max 50 videos, no user id | **AES-GCM-256 encrypted** |
| `aun:not-interested:v1`, mirrored in the `aun_ni` cookie | Personal | Videos a signed-out viewer asked not to be suggested; the server renders pages without them | Until sign-in (merged into the account) or cleared, max 50 videos | Minimised: video ids only. The cookie is first-party, SameSite=Lax, Secure on https, 1 year |
| `video_views_tracked` | Personal | Avoid double-counting a view | 30 minutes (pruned on every load) | Minimised: video ids and timestamps only |
| `aun_acting_as` | Session | Account and channel in use, so open tabs agree | Until sign-out | Not sensitive |
| `aun_auth_active` | Session | Active account last seen on the sign-in server | Until sign-out | Not sensitive |
| `al-ummah-ab-assignments` | Tracking | Stable A/B variants | Only with experiments consent; purged on withdrawal | |
| `darkmode`, `preferred-language`, `videoPlayerVolume`, `video-player-playback-rate`, `subtitle-settings`, `last-subtitle-track` | Preference | UI preferences | Until cleared | Not personal |
| `pendingVideoAnalytics` (legacy) | Tracking | No longer written. It was an unbounded backup of analytics events that was never sent | Purged on every load | |

### Encryption design (AC 1)

`apps/web/src/lib/crypto.ts` and `apps/web/src/lib/storage/EncryptedStorage.ts`:

- Each browser gets a **non-extractable AES-GCM-256 CryptoKey**, generated with WebCrypto and
  stored in IndexedDB (`aun-secure-store`). IndexedDB stores the key object, not its bytes, and
  the bytes can never be exported.
- **No secret ships in the bundle.** The previous design relied on `NEXT_PUBLIC_ENCRYPTION_SECRET`,
  which is public by definition. It was also unset in builds and used a random salt per page
  load, so data could not be decrypted after a reload.
- A random 96-bit IV is used per write. The storage key is bound as associated data, so
  ciphertexts cannot be swapped between keys. GCM authentication replaces the separate HMAC
  from the plan.
- Every value has an expiry. The sweep removes expired values without decrypting them.
  Deleting the key ("Clear data on this device", or erasure) makes every value unreadable
  (crypto-shredding).
- If WebCrypto or IndexedDB is unavailable, values are kept in memory only. They are never
  written to disk in plaintext.
- Threat model: this protects data at rest (disk or profile copies, backups, other local
  software). It does not protect against script running on our origin. The Story 1.2 CSP and
  listener validation cover that.

## 5. Consent (AC 3, 4)

- Banner: `apps/web/src/components/consent/ConsentBanner` (LTR) and `ConsentBanner/rtl` (RTL),
  in English and Arabic. It appears until the user decides. "Accept all" and "Reject all" have
  equal weight and are one click each. "Customize" offers per-category switches, all off by
  default.
- Categories: `analytics` (video engagement analytics), `experiments` (A/B tests),
  `performance` (web vitals, player QoS). Strictly necessary storage is listed but cannot be
  turned off.
- **Default deny** is enforced in two places:
  - Client: `VideoAnalytics.addEvent`, `ExperimentAnalytics.trackEvent`,
    `ABTestingEngine.assignVariant/persistAssignments`, `WebVitalsMonitor.handleMetric` and
    `VideoPerformanceMonitor.sendMetrics` all check `hasConsent()`.
  - Server: `forwardClientEvents` (`/api/analytics/ab-test`, `/api/analytics/performance`) reads
    the `aun_consent` cookie and drops beacons without consent (202, `reason: no-consent`).
- Withdrawal (Settings > Privacy & data) takes effect immediately. Data collected under the
  withdrawn category is removed from the device. Queued analytics events are reduced to
  anonymous view counts.
- Audit trail: signed-in users' decisions are recorded server-side in `PUT /api/privacy/consent`
  (profile `privacyConsent.current` plus the last 50 decisions in `history`).
- Third-party trackers: the CSP no longer allows `static.cloudflareinsights.com`. **Decision
  needed:** keep Cloudflare Web Analytics disabled for the zone, or load it only after
  `analytics` consent.

## 6. Data subject rights (AC 2)

UI: `/{en|ar}/settings/privacy` (`apps/web/src/components/privacySettings`, LTR and RTL).

| Right | How |
|---|---|
| Access / portability (Art. 15, 20) | **Download my data**. Calls `GET /api/privacy/export`, which returns JSON with profile, consent record, channels (+ sections, tabs), owned video metadata (other people's comments reduced to counts), the user's video comments and reactions, subscriptions, watch history (new and legacy), community posts/comments/likes/poll votes, playlists, the Not interested list, upload templates and reports filed. Large accounts are exported in passes (`complete:false` + `resumeToken`, `?resume=`). The client merges the passes into one file. |
| Erasure (Art. 17) | **Delete my data** (type the confirmation word). Calls `DELETE /api/privacy/data` with `{"confirm":"DELETE"}`. **Deleted:** profile, owned channels with their sections and tabs, owned videos (their subtitles and media by the job below), posts of owned channels with their comment/like/vote trees, watch history, upload templates, playlists, the user's subscriptions on other channels, their Not interested list, likes/dislikes, post likes, poll votes, comment likes. **Anonymised** (tombstone `deleted-user`, content emptied, thread kept): the user's comments in other people's threads, and reports they filed (R2, plus D1 via the `UserDataErased` queue message handled by the processor). **Media** (job `user.erase-media`, `lib/privacy/erase-media.ts`, shown on the admin Jobs page with its state and reason; written down before each record is deleted; deleted from 24 hours after the last record went on, retried for about a day, looked at once more 6 hours later): R2 renditions, downloads, thumbnails, kept originals and audio tracks of the deleted videos and their CDN copies, their subtitles, their review frames, audio and transcripts (`review/`, recordings and audio tracks too), their Bunny Stream videos, live recordings, caption work files, the post images of their channels, every avatar and cover ever uploaded for their channels, and the profile images whose upload recorded them as theirs (`image_owners`, the upload's own marker; a profile image's row keeps the uploader's id until its file is gone; so does its row in `media_erase_targets`, which keeps a takedown and the deletion apart, until the job's first round is over. The table's other rows, ids of deleted records and when their media went, are kept as long as the job's own row, 2 years). **Kept:** the sealed records of items reported for child safety (legal obligation, §3); images and videos the person uploaded to a channel that still exists (the channel's, without their name); an image another person uploaded to a deleted channel while their own profile or channel shows it, or when that cannot be told (an unreadable record, more than 200 channels); profile and channel images uploaded before the marker, or only named by a record: whose they are cannot be proven, so they are listed in the job and on the Errors page for an admin; media under an open takedown case, or an image whose uploader is, until the case's own job is done; Bunny's edge copies of images until they expire, where no account key is set. **Made unlinkable:** the person's entries in the event archive (§3): the processor deletes their pseudonym secret. The operation is idempotent and resumable (`resumeToken`). The client repeats it until `complete:true`, then clears this device's data. |
| Sign-in account | Linked from the same page (**Open account settings**, `AUTH_PROFILE_URL` or derived from the issuer). **Decision needed:** the auth service has no self-service account deletion yet (only admin `deleteUser`). Add it there, or define a support process with a 30-day SLA. |
| Rectification (Art. 16) | Existing profile, channel and content edit screens. |
| Restriction / objection (Art. 18, 21) | Consent withdrawal, watch-history clear/remove, comment and post deletion. |

Each request is bounded by an operation budget (`PRIVACY_OP_BUDGET`, default 900 R2
operations, under the Workers subrequest limit). Where it has to scan, export reads R2 list pages of 100 objects.
Interrupted pages are redone on resume. The client carries the progress between passes as a sealed `resumeToken` (`lib/privacy/resume-state.ts`), which continues the run it came from for 24 hours; any other token starts over (an export then says `restarted: true`). A run that needs another pass and cannot make a token answers 503 `resume_unavailable`. What is on a channel counts as its owner's, read from the live channel record: a record on someone else's channel that still names the erased account goes to the channel's owner. A channel record that cannot be read is left out (export, `unreadableChannels`) or left in place (erase, `errors`) and flagged on the admin Errors page. Export rolls back partial pages, so merged exports
contain no duplicates.

Erasure (#1073) and export (#184) find the user's records through indexes, so their cost
follows the user, not the environment:

| Data | Found through |
|---|---|
| Owned channels, owned videos (trashed included, and members' uploads on owned channels) | D1 `content_ownership` |
| Sections, tabs, posts of owned channels, watch history, upload templates, subtitles | key prefixes |
| Reactions and comments on other videos, legacy subscriptions on other channels, posts written on other channels, comments/likes/votes/comment likes on other posts, playlists, reports and report claims | D1 `privacy_footprints` (`apps/api-videos/src/lib/privacy/footprints.ts`) |
| Live stream records | `livestream:` prefix listing (no owner index) |

Every api-videos write to those buckets records who it names in `privacy_footprints`. A
one-time backfill pass per bucket records older data (`POST /internal/privacy/footprints/backfill`,
dry run by default). A bucket's footprints are trusted only after a complete pass and while no
footprint write has failed since. Until then that bucket is scanned as before, so nothing is
skipped. The erased user's footprint rows are deleted with the profile.
The export decides once per run which buckets it reads through their index, and keeps that
in its `resumeToken`: a run never mixes both ways for one bucket. If an index the run relied on
stops being trusted, the next pass starts the run over (`restarted: true`) and scans that bucket.

Known follow-ups:
- Cached post like counters and poll results are recomputed the next time someone likes or votes on that post.
- Images whose uploader cannot be proven (uploaded before the marker, or only named by a record) stay on Bunny Storage until an admin has looked at them (the job's result, and an Errors page item).

## 7. Retention enforcement (AC 5)

- Server: api-videos runs a cron trigger (`17 3 * * *`, in `wrangler.jsonc` and
  `wrangler.qa.jsonc`) that calls `enforceRetention()` (`apps/api-videos/src/lib/privacy/retention.ts`).
  - Watch history: entries whose R2 `uploaded` time (rewritten on every progress update) is
    older than `WATCH_HISTORY_RETENTION_DAYS = 548` are deleted.
  - Archive bucket: everything in it except the rollups is deleted after
    `EVENT_ARCHIVE_RETENTION_DAYS = 395`, by the event's time in the key (to the second), not by
    upload time: an erasure that replaces titles rewrites an old object. A key of an unknown layout
    is never deleted.
  - Each part (watch history, and five parts of the archive) has its own share of the run's storage
    operations, so none can starve another, and an error in one does not stop the others.
  - Parts whose keys sort by time are read from the oldest and stop at the first key to keep. The
    others have to be listed in full: a run goes on where the last one stopped and starts over after
    the end. The position is one object, `ops/retention-sweep.json` in `global_settings`. While a
    pass is unfinished it holds the last key handled (for watch history `{userId}:{videoId}`), and
    the next day's run replaces it.
  - A part that has not been finished for more than 7 days opens the item "Cleanup of expired
    personal data is behind" on the admin Errors page. The first run with nothing behind closes it.
  - Optional backstop, not applied: R2 lifecycle rules. They go by time since the last write, delete
    within about a day of it, and need no listing, but live outside this repository and report nothing here. Use one
    rule per prefix. **Never add a rule without a prefix to `al-ummah-now-messages`: it would delete
    the rollups too.**
    ```bash
    wrangler r2 bucket lifecycle add <watch-history bucket> expire-548d --expire-days 548
    wrangler r2 bucket lifecycle add <messages bucket> events-395d 2 --expire-days 395
    wrangler r2 bucket lifecycle add <messages bucket> sections-395d channel-sections/ --expire-days 395
    wrangler r2 bucket lifecycle add <messages bucket> tabs-395d channel-tabs/ --expire-days 395
    wrangler r2 bucket lifecycle add <messages bucket> section-events-395d analytics/sections/ --expire-days 395
    wrangler r2 bucket lifecycle add <messages bucket> tab-events-395d analytics/tabs/ --expire-days 395
    ```
- Browser: `enforceLocalRetention()` runs on every page load (SecurityBootstrap). It removes
  expired encrypted values, legacy tracking keys, unconsented experiment data and stale view
  markers.

**Decision needed (proposed defaults):** watch history 18 months, event archive 13 months
(CNIL guidance for audience measurement), consent 6 months, on-device watch progress 90 days.

## 8. Audit checklist (AC 6)

- [x] Data inventory and legal bases documented (this page)
- [x] Encryption of sensitive client-side data, with no shipped secret
- [x] Consent banner with default deny, granular choices, withdrawal, audit trail, and server-side enforcement
- [x] Access/export and erasure endpoints and UI, covered by unit tests
- [x] Retention periods defined and enforced
- [ ] Privacy notice / cookie policy page with the final wording (product/legal)
- [ ] DPIA (Art. 35) for viewing-history processing (legal)
- [ ] Records of processing (Art. 30) and sub-processor DPAs (Cloudflare, Bunny.net) (legal)
- [ ] Third-party GDPR audit (scheduled by legal)
