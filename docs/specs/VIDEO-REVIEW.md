# Pre-publication video review: build contract

**Status:** building (owner decisions VR1–VR16 taken 2026-11-13)
**Wiki:** `epics/AUN-VIDEO-REVIEW-pre-publication-review.md` (AlUmmahNowWiki) has the spec, decisions and costs.
**Shared contract:** `packages/shared-types/src/video-review.ts`. This page says who does what with it.

## 1. Rules that never bend

1. **Production only.** The env gate `VIDEO_REVIEW_ALLOWED` is `"true"` only in the production wrangler configs of api-videos, processor and admin-api. `check:config` pins production to `"true"` and stage to `"false"`; QA sets `"false"`. `effectiveReviewMode()` returns `off` anywhere else, whatever the settings say. QA, stage, previews and the local stack never run a check and never hold a video.
2. **Open-weight models only.** Workers AI hosts them. Model ids live in the settings (`models.*`) and must match `@cf/<org>/<model>`.
3. **No real AI call in any test or CI run.** The processor's `ModerationProvider` has two adapters: `WorkersAiModerationProvider` and `FixtureModerationProvider`. A loud guard throws if the Workers AI adapter is constructed while `NODE_ENV=test`, `CI=true` or `E2E_ENV` is set. Tests and the local stack use fixtures: `clean`, `nsfw_frame@42000`, `explicit_ar_transcript`, `high_risk_metadata`, `provider_down` and `slow`.
4. **Fail safe.** If a check errors after its retries, the budget stops, extraction fails or a setting can't be read, the video is held for a person (or, for unreadable settings, review is off). An unchecked video is never published in an enforce mode.
5. **NSFW always holds** (VR2), trusted channels included. Escalations (minors with any sexual score, violent extremism) go to senior reviewers only.
6. **Single writer.** A video's `review` field is written only by api-videos: the upload gate (`lib/review/gate.ts`) and `/internal/review/*`. Review rows (`content_reviews`, `content_review_findings` in reports D1, migration 0024) are written by the processor (the automated check) and admin-api (people).

## 2. Lifecycle

```
upload complete ──(gate: enforce* → review.status=checking | trusted → post_review)──▶ processing
transcode job (apps/media) ── frames + audio → MEDIA_PRIVATE review/<id>/<rev>/manifest.json
            │ job "ready" event (api-videos /internal/media) carries review media keys
            ▼
api-videos queues VideoReviewScan (MODERATION_QUEUE) ──▶ processor review consumer
            │ provider checks → findings → routeReview() → content_reviews row (+ findings)
            ▼
processor → api-videos POST /internal/review/:videoId/outcome
            ├─ approve → review.status=approved → publishedAt + subscriber announce (if released)
            └─ hold    → review.status=in_review → reviewer alert (in-app, websocket, push)
reviewer (admin-web or native) → admin-api decide → api-videos POST /internal/review/:videoId/decision
            ├─ approve → approved → publish/announce, creator notice
            └─ reject  → rejected (private to owner) → creator notice with reason; appeal once
```

- **Shadow:** the gate writes nothing. The scan still runs and records a `content_reviews` row with `status='shadow'` and the `route` it would have taken. The video never changes.
- **Metadata edit** of a cleared video (one by one, in bulk, by an undo or from captions): the new text is checked on its own (`trigger: 'metadata_edit'`), as a review with an id and a row of its own.
  - `review.edit` on the video links the newest such check (`reviewId`) to the review of the video itself (`of`). Neither writes over the other: the result of the full check and a person's decision stay.
  - Only an NSFW or escalation hit pulls the video back. The check of the text is then `review.reviewId`, the one a person decides and the creator may appeal. Any other hold leaves the video public and waits in the queue; approving it changes nothing on the video, rejecting it takes the video down (undo restores what was).
  - An edit while the check of the video runs sets `review.editPending`; the text is checked when that check ends or a person decides. A held or rejected video is not checked again: the reviewer sees the text as it is.
  - An edit after an edit supersedes it: the older result is kept as a record (`status='shadow'`), unless it is an escalation, which stays with the seniors.
  - A changed name of an audio track is checked the same way (`track.review.edit`).
- **Resubmit** after a rejection: creator edits, then `POST /api/videos/:id/review/resubmit`, which starts a new review (`trigger: 'resubmit'`, new reviewId).
- **Live:** never pre-reviewed. When the VOD is ready it is scanned post-hoc (`trigger: 'live_vod'`, `timing: 'post'`); an NSFW or escalation hit pulls the VOD back.
  - **How (#1295).** Self-hosted finalize and the Bunny VOD poll call one "recording ready" hook (`lib/live/vod-ready.ts`), which starts a `post_review` review on the `livestream:{id}` record (`review`, `reviewSessionId`; shadow mode: `reviewShadow` only). api-videos sends a `LiveReviewJobMessage` on the transcode queue with the recording's playlist (Bunny: signed). The media worker's DO `live:<streamId>` gives the container read-only `vod.internal` (only under that recording's directory) and `review.internal`. The container's `POST /review` reads one variant of the master (the smallest at least 360 px tall) and extracts frames and audio under `review/<streamId>/<rev>/`. The media worker then reports to `POST /internal/review/livestream/:id/media`, and api-videos queues the scan (`subject: 'livestream'`). An extraction that gives up still reports, so the check runs on the title and thumbnail (partial).
  - The processor writes a `content_reviews` row with `subject_type = 'livestream'` and posts to `/internal/review/livestream/:id/outcome`. The state machine is the video one (`outcomeTransition` / `decisionTransition` in `lib/review/apply.ts`). admin-api sends decisions and undo to `/internal/review/livestream/:id/decision`. The review page reads the recording from `GET /internal/review/livestream/:id` (signed playlist) and plays it, and retention purges its review media like a video's.
  - **Who sees it.** An ended stream whose review is `in_review`, `appealed` or `rejected` reaches its owner only: the stream page and state return 404 to everyone else, and the live list leaves it out. `post_review` and `approved` recordings play for everyone. The hold is tied to a session really going live, never to `status` or a provisioned session (both are the owner's to change): when the current session goes live (`markStreamLive`: first segment or Bunny publishing), `liveAgainSessionId` ends the hold for that session, since live is never pre-reviewed. A held recording's URL stays owner-only either way. Other viewers never get `review`, the shadow marker or `reviewSessionId`. The owner gets the same "approved" / "not approved" notices as for a video, linking to Studio → Live.
- **Other entry points** that create a video ready to play (imports, the Tools importer, admin restores of never-reviewed uploads) call the same gate before the first `ready` write.

## 3. api-videos (owns video state and settings)

| What | Where |
|---|---|
| Gate at upload complete | `lib/review/gate.ts`, `lib/uploads/lifecycle.ts` (done in the foundation PR) |
| Settings read | `readVideoReviewSettings(env.global_settings)`, 30 s cache |
| Queue the scan when the transcode is ready (or at once with no manifest when R2 delivery is off or the job failed: `partial`) | `lib/media/r2-delivery.ts` job-event handler → `lib/review/scan.ts` |
| `POST /internal/review/:videoId/outcome` (processor, X-API-Key) | apply `ReviewOutcomeRequest`: CAS update of `review`; approve → `markPublished` + `announceNewVideo` + search sync + creator notice; hold → `in_review` with `holdCause` |
| `POST /internal/review/:videoId/decision` (admin-api, X-API-Key) | apply `ReviewDecisionRequest`, including undo within `REVIEW_UNDO_MINUTES` |
| `POST /internal/review/:videoId/scan` (admin-api, X-API-Key; also under `livestream/:id` and `audio-track/:videoId/:trackId`) | runs the check again under the same review (`lib/review/recheck.ts`). An item held as `check_failed` goes back to `checking`; a public one stays public. 409 when a person has decided, the review is not the current one, it is held for another reason, or the check is still going: queued within the hour, or its progress file is younger than 30 minutes. Also for the newest check of an edited text (`review.edit`, or a track's): the text is checked again under the same id, whatever was decided on the video, which stays as it is. One that a later edit replaced is not the current one |
| Check of an edited text | `queueEditCheck` in `lib/review/scan.ts`; `lib/review/apply.ts` takes outcomes and decisions for either of the video's two reviews |
| `POST /api/videos/:id/review/appeal` (owner) | once per rejection (`appealUsed`), status → `appealed`. Admin-api assigns a reviewer other than the one who decided (VR10) |
| `POST /api/videos/:id/review/resubmit` (owner) | rejected → checking with a new review |
| Owner-facing fields | the owner and members with `video.view_private` get `review.{status, etaAt, reasonCode, decidedAt, appealUsed}` plus `reviewQueueMinutes` (live queue time, from admin-api stats, cached 1 min). Everyone else never gets `review`. `holdCause` is admins only |
| Scheduled publish (VR8) | the scheduler still releases at the time; the video stays hidden until approved; on approval `publishedAt` and the announcement happen then, and the creator is told |
| Quran recitation (#1271) | the processor's review matches the transcript against the AUN-CAPTIONS index (`quran/review-matcher.ts`, QF Content Sync copy). Placed spans (`confirmed`, `context`, basmala) are checked on their own and tagged `quranRef`; `routeReview` leaves them out of violence and hate. The transcript is split at the spans, so nearby commentary is never tagged. A mere suggestion is not excluded, and with no fresh copy nothing is (fail safe: a person decides) |
| Caption draft (VR11) | the processor stores the transcript as a review artifact; `POST /api/videos/:id/review/transcript/claim` copies it into the captions draft store (AUN-CAPTIONS), after which it is the creator's caption and survives the review purge. Quran spans follow the captions rules (references, never ASR text) |
| Channel trust | `channel.reviewTrusted` (admin-api sets it; audited) |
| Studio | `studio-status.ts` gets `in_review` (checking / in_review / appealed) and `rejected`; badge text "In review", "Usually within 5 minutes" (checking) / "A reviewer will check it · about N min" (in_review) / "Not approved: <reason>" (rejected) with Appeal and Edit and resubmit. en + ar (`مرئي` wording rule) |

## 4. processor (runs the checks)

- **Consumer:** `MessageType.VideoReviewScan` on the moderation queue, in its own module `src/review/`.
- **Two looks (`pipeline.ts`, `looks.ts`):** what the first look finds holds nothing until a second one, which sees it on its own, says so too.
  - **Pictures:** every frame, 4 per call (`models.frames`, typed questions: sexual, gore, disturbing, minor_present). Frames with nothing on them (all one colour) are counted and not sent. Of each scene with something in it the highest few frames, every frame the first look is sure of, and what was in one call with such a frame go to `models.imageReview` one by one. The thumbnail goes there directly.
  - **A picture counts from a last score of 0.2** (`PICTURE_MIN_SCORE`). Below that it is no finding and adds nothing to others. The first look keeps its lower limits, so what gets a second look does not change.
  - **Speech:** Whisper (`models.transcribe`, VAD off, language explicit), without what it makes up over silence and music, then in passages of whole words with their times.
    The first word of a sentence counts as at most 0.8 s long, because Whisper starts it in the pause before. Measured on one synthetic English voice: within 1 s for 698 of 699 sentences found, typically 0.45 s. Arabic is not measured.
  - **Text** (transcript passages, title, description and tags): Llama Guard (`models.textGuard`, English) and `models.textPolicy` (`text-check/rules.ts`, the same rules AI moderation uses). A category they mark is asked again with what is said before and after, the kind of text, and up to 8 answered examples. It stands only when the second look says so and quotes the words; the finding has the words, their own time (`time_approx` when only the passage's is known) and, for written text, the field.
  - **About a child** (`child_safety`, S4): asked from a first score of 0.1. From 0.5 the second look cannot take it back; it then goes to a person.
  - A second look that could not run leaves the first result to a person, and the review ends as `check_failed`. That is "no answer": it is shown and counted apart, never as passed and never as a flag.
  - Quran matcher hook (references only), then `routeReview()`.
- **Titles:** AI moderation and the video review ask once. The review takes over the result AI moderation has for the same text (`signal_id`), so it is one flag, answered in either place.
- **Stricter validation of model answers:** an answer that is incomplete or does not have the expected form is asked for again and then counts as "no answer".
  The text model writes to a JSON schema the provider enforces (`TEXT_POLICY_FORMAT`, `textLookFormat`; the second look at a message is asked in words), and its answer is still read strictly, never repaired. Asked again, the question is drawn differently (temperature and seed), since the same question gives the same reply. The log line of a reply that was no answer holds its size, finish reason and kind (`reply`), never its words.
- **Writes:** one `content_reviews` row and only the flagged findings. Costs go to the existing `ai_usage_daily` with `feature='video_review'`. Every row records model ids and the prompt version.
- **Long videos (`review/progress.ts`):** a queue run is ended by the runtime after 15 minutes, with no log line. So no step starts after 9 minutes of a run, and every step has a time limit (image 1 minute, text 2, audio chunk 3).
  - Finished steps are kept in `progress-<reviewId>.json` next to the manifest, saved about every 20 seconds and when a run stops. The next run goes on from there and pays for no kept step again. The file is deleted when the review ends; it lies under `review/<id>/`, so the retention purge would take a forgotten one.
  - A stopped run queues the same scan with `continuation: n` on the moderation queue (binding `MODERATION_QUEUE`), a new message with retries of its own. A call that fails after other steps worked does the same, a minute later. After 20 continuations the review holds as `check_failed`.
  - Calls run side by side: 4 image or text calls, 2 audio chunks.
  - A scan that still ends in the dead-letter queue is held as `check_failed` from there, on the row and on the video. If the videos API is down it is tried again 5 times, 5 minutes apart.
  - A person's decision made while the check is going on stands, and the check ends.
- **Budget:** `settings.dailyBudgetUsd`. Each run reserves the worst case of what is left to do, from the manifest's own frames and audio, before the calls (the Epic 28 pattern), and gives back what it did not spend. The reservation is in the progress file, so the next run gives back that of a run the runtime ended. At the stop, a new review routes with `budgetStopped` (held for a person); one that has begun is finished.
- **Retries:** 3, a minute apart, then `checkFailed`. A thumbnail that is not made yet is waited for without using a retry: 12 times, 5 minutes apart. Its URL is asked for at the time of the check (`GET /internal/review/:videoId/thumbnail`), since only api-videos can sign it. A partial check (no manifest) runs metadata and thumbnail only and holds as `check_failed` in `enforce` (NSFW must never pass unchecked frames).
- **Calls** api-videos `/internal/review/:videoId/outcome` through a new `VIDEOS` service binding (X-API-Key = INTERNAL_API_KEY). Shadow records only.
- **Alerts:** on a hold, a `review_needed` notification to every reviewer (in-app and push through the existing notifications pipeline) and a websocket broadcast on `admin:review`. Escalations go to senior reviewers only.
  The staff Admin app has its own two alerts, off until the person turns them on: an item is waiting for review (by the rota and escalation times on /review-alerts), and a review they claimed or were alerted about has been decided. Fixed sentences, at most one an hour of each, the role read again before every send, and never about escalations or items under a case (`apps/processor/src/review-alerts`).
- **Creator email on a rejection (#1279):** besides the in-app `reviewRejected` notice, admin-api queues a "video not approved" email on `CONTACT_MAIL_QUEUE` (lib/review/rejection-mail.ts), delayed past the 10-minute undo window. At send time it checks the review is still that rejection, so an undone or re-decided review sends nothing. One language: the creator's saved email language, else the language of the admin who rejected it (admin-web sends its UI language with the decision). It names the video, gives the reason in the words Studio uses, and links to the video in Studio to edit and resubmit or appeal. "Email me about my account" off means no email. A final failure is a needs-action item with Retry (`review-rejection-email`).
- **Retention:** media under `review/` and finding text are purged by the admin-api cron when `media_purge_after` passes.

## 5. media transcoder (extracts review media)

- **In the existing transcode pass,** when the job message has `review: { rev, frameIntervalSeconds, sceneThreshold, maxFrames }`:
  - frames are `fps=1/interval` plus `select='gt(scene,T)'` at 512 px JPEG, with perceptual-hash dedupe that always keeps scene cuts
  - 16 kHz mono chunks of 10 minutes or less
  - everything goes to `MEDIA_PRIVATE review/<videoId>/<rev>/`, with `manifest.json` (`ReviewMediaManifest`) written last
- **Over the cap:** the interval widens and `capped: true` is set.
- **Event:** the job's `ready` event carries `reviewManifestKey`.

## 6. admin-api (people; web and native clients)

JSON only, cursor paging, the same auth as the other admin routes. It is built for the native admin app.

| Route | Does |
|---|---|
| `GET /api/review/queue?tab=action_needed\|checking\|passed\|history\|shadow&sort=&cursor=&limit=&escalated=&q=` | the queue, below |
| `GET /api/review/video/:videoId` | the two checks of one video: its title and description (AI moderation), and its picture and sound. Moderators and admins only |
| `GET /api/review/:id` | detail: subject summary, findings, frame strip (signed short-lived URLs from MEDIA_PRIVATE through an admin-api media route), transcript spans, metadata, prior decisions, appeal |
| `POST /api/review/:id/reveal` | audited reveal of a blurred NSFW item (moderation_actions `reveal`) |
| `POST /api/review/audit/capture` | a screenshot or screen recording while a native app shows the queue: `event` (`screenshot`, `recording_started`, `recording_stopped`), `installId`, and `reviewId` when a review is open. In the admin audit log (`review_capture.*`); the same event again within 10 seconds is stored once |
| `POST /api/review/:id/decision` | (optional `version`: the review as the reviewer saw it) approve or reject (`reasonCode`, `note`), or escalate; undo within 10 minutes. Calls api-videos `/internal/review/:videoId/decision` |
| `POST /api/review/:id/claim` | assign to me for 3 minutes; claiming again renews it |
| `GET`/`PUT /api/review/settings` | the settings (super admin; audited `config_change`). Switching to `enforce` or `enforce_nsfw` answers 409 `not_ready` with what is missing (§10) unless `confirmNotReady: true` is sent. `categoryLimits` is ignored here |
| `PUT /api/review/:id/answers`, `PUT /api/review/answers` | right, wrong or taken back (`null`), for findings of one review or for all open ones of several |
| `POST /api/review/:id/missed`, `PUT`/`DELETE /api/review/:id/missed/:missedId`, `PUT /api/review/:id/clean` | something the check missed; nothing was missed |
| `GET /api/review/accuracy` | how often the check is right, suggested limits, and whether it is ready to hold videos (admins) |
| `PUT /api/review/limits` | `{category, limit, from}`: accepts a suggested limit, or goes lower or back to none (admins; audited) |
| `GET /api/review/check-again?hours=2` | checks to run again (the same people as the settings): `stopped`, still `checking` after `hours`, and `failed`, held as `check_failed`; up to 50 of each, `more` when there are others. And `older`: results that were only recorded, by an older version of the check, while their pictures and sound are kept, with about what each will cost (`estimates`: twice what the earlier check cost). Changes nothing |
| `POST /api/review/check-again` | `{ids, hours?}`, 1 to 25 reviews: an answer for each, `queued` or `why` (`still_going`, `decided`, `claimed`, `not_current`, `other_reason`, `review_off`, `not_found`, `not_queued`, `media_gone`). Audited `review_check_again`. A check that ended in the dead-letter queue before it saved anything starts over; its item on the Errors page closes by itself once the review has a result (hourly sweep, `lib/errors-sweep.ts`) |
| `GET /api/review/stats` | queue size, median and live queue time, shadow agreement; the mode, whether the checks may run here, the state of the text checks; checks without an answer apart from those that would hold; today's checks (videos, passed, held, failed, when the last one ended, when the day starts again) and their cost |
| `POST /api/review/devices` | register a reviewer's push device (native), or reuse the existing push registration |
| `GET /api/me` | the signed-in staff member: `userId`, `displayName`, `displayNameLocalized`, `roles`, `permissions`. Someone who is not staff gets 403 `staff_only` |

- **Queue tabs and sorts:** `passed` is what the automated check let through by itself, by the time of the check. A person's decision is never in it.
  - `sort` is `urgent` (action needed only: escalations, then the longest wait), `oldest`, `newest`, `longest_wait`, `shortest_wait`, `status_asc|desc` or `reason_asc|desc`. Action needed opens on `urgent`, every other tab on `newest`. Every order ends in the id, so it is stable.
  - The cursor carries the tab and the sort it was made for. With another tab or sort it starts at the first page.
- **Search:** `q` finds words of the title or the channel name, in English and Arabic, in every tab, with the tab's sorts and pages. It matches as the site search does: every word, from its start, Arabic letter forms, tashkeel, the article and digits folded.
  - It looks at the newest 500 rows of the tab. `searchLimited` in the answer is true when the tab holds more; it is there only with `q`.
  - Nothing is stored for it: the names are looked up when somebody searches, 100 rows at a time until the page is full, so a renamed or erased item is right at once. When the names cannot be read the answer is 503 `search_unavailable`, never an empty list.
  - At most, one search reads 501 rows by index for each status of the tab (twice that for a senior reviewer), 500 rows by key, and makes five lookups and one for the page. Without `q` nothing more is read.
  - A stored index is worth it once a tab people search holds more than 500 rows (#2821).
- **Today:** the UTC day the AI budget counts. The cost is what `ai_usage_daily` has for the feature `video_review`: every AI call, also of a check that failed or was only partly done.
- **One video's checks:** neither check speaks for the other. A review with the senior reviewers says only that to anyone else, and a video under a takedown answers like an unknown id.
- **Two reviewers on one review (#1297):** the database decides, in one conditional write, who gets a claim and whose decision counts.
  - Claiming or deciding a review another reviewer holds answers 409 `claimed` with `assignedTo`, `assignedToName` and `claimExpiresAt`. There is no take-over: a claim that is not renewed runs out by itself.
  - A decision on an older `version`, or on a review that is already decided, answers 409 `already_decided` with `status`, `decision`, `decidedBy`, `decidedByName`, `decidedAt` and the current `version`. A client that sends no `version` is still refused once the review is decided. The version goes up on every change of the review, never on a claim.
- **Checking again:** the review keeps its id, so a check that stopped goes on from its saved steps.
  - The row goes back to `checking` with its old result cleared, in one conditional write; of two requests one goes on. When api-videos refuses, the row is put back as it was.
  - A review a person decided, holds or escalated is left alone. A decision made while the new check runs stands.
  - Nothing is approved by asking: only a finished check or a person ends `checking`.
  - `updated_at` of a row in `checking` is when its check was last queued; the `hours` count from it. The Jobs page shows the new check as another run of the same job.
  - **Recorded results** (`older`) are checked again only while the check only records: the same review id, the result written anew, the video untouched. An admin starts it, 25 at a time, within the daily budget. Never automatic.
- **Names:** reviews carry `title`, `channel_name`, `assigned_to_name` and `decided_by_name`, each also as `_en` and `_ar` (null when there is none), so clients never show ids. The names in a 409 end in `En` and `Ar`.

- **Roles:** `content_reviewer` (reviews `status in (in_review, appealed)`, never escalations) and `senior_reviewer` (everything, including minors and escalations, and appeals of their own team). The owner is the first senior reviewer (VR7).
- **Appeals keep the original review's handling:** who may see and decide it, the fresh sign-in and the cover over its media follow the review it is about (`appeal_of`, all the way up). The processor copies the marks onto the appeal's row, and admin-api reads them through `appeal_of` at every list, count, read and decision (shared-types `review-appeals.ts`).
  - **Where they work:** both roles are assigned in AlUmmahNowAuth (role catalogue, migration `0037_reviewer_roles`) and carried in tokens. admin-api lets them reach `/api/review/*` and `/api/me` only. In admin-web they get a review-only shell (#1284): the nav shows only Moderation → Videos in review, the landing pages (`/`, `/dashboard`) open the queue, every other page is access-denied (the middleware routes every request, client navigations included), the command palette searches pages only, and the review settings are read-only (admins change them; moderators also see them read-only).
- **Retention cron:** purges review media and finding text after `media_purge_after`; aggregates rows older than 12 months.

## 7. admin-web

The **Videos in review** queue sits under Moderation. Its tabs are Needs you, Being checked, Passed automatically, Decided and Only recorded. Each column with an order can be sorted, and the sort, the tab and the page size are in the URL.

Above the list it says whether the check of picture and sound is on, only records or is off, what it did today and what that cost (never $0 when something was spent). While it is off, it says whether titles and descriptions are still checked on the AI moderation page.

A video's page has a **Moderation check** card with one line for the title and description and one for the picture and sound. The line for the text shows the newest text (`moderation_signals.text_at`; a long text is checked in parts that share it), except that a flag nobody has looked at yet comes first, because it waits in the queue. A text the AI let through and a person marked shows as flagged, with what was missed and who said so, never as passed.

**Review screen:**
- a player at 1× to 3× speed, with timeline markers at flagged timestamps (key `N` jumps to the next)
- a frame strip with flagged frames outlined
- the transcript, with flagged spans, click-to-seek, RTL Arabic and Quran reference chips
- the metadata, with flagged words

**Checking again:** admins and super admins have **Run failed checks again** above the tabs. It counts the checks that stopped or failed, asks in the in-app dialog, sends them a few at a time, and lists those that did not start with the reason. A review that is being checked or whose check failed has **Check again** in its Decision card.

**NSFW handling:** thumbnails and frames are blurred by default and revealed one at a time with a button, and the player starts blurred on NSFW items.

**Actions:** approve, reject with a reason, escalate, and undo. The settings page edits every threshold, the ETA and the budget.

**Claims:** the queue and the review name who has a review and until when, and the decision buttons are off for everyone else. The reviewer's own claim is renewed every minute while the page is visible.

Everything is keyboard accessible and in en and ar.

## 8. Images (VR16)

- **Community post with images:** the post is created held (`review.status: 'checking'`) while its images are checked with the frames pipeline (stage 1 then stage 2, `subject_type='post'`): slides, article and quiz pictures too, all of them, in groups of 10. The post is clean only when every group is; one group that holds or rejects decides for the **whole post**. Slides our own server draws from text that is checked are left out.
- **An edit of a published post** (`lib/review/post-edits.ts`): only pictures the post did not have checked before are checked. Until then the edited content waits in `post-edits/<channelId>/<postId>/<reviewId>.json` and everyone keeps seeing the post as it was; the author sees the new version with "being checked". The post itself says only that an edit waits (`editReview`), never what is in it, and no public answer has even that. Clean: the edit takes effect. Rejected: the post stays as it was. Audience, comments and pin take effect at once. A takedown, a purge, an erasure and an export of the post include the waiting edit.
- **A decision on a version that was edited since:** nothing is approved or rejected. api-videos answers 409 `edited_since` (with `problem: nothing_waits` when no newer version waits), and the review leaves the queue undecided (`shadow`, action `review_closed_edited`). The page says that the post was edited and that its new version is being checked, and leads back to the queue.
- **Moving pictures** (GIF, and animated WebP and PNG) are not judged by the check: each new one waits for a person (hold cause `animated`), and the reviewers are alerted. One that is byte for byte the same as one a person approved passes.
- **Avatar, banner or profile picture:** there is no post to hold. The new image is served only once it is clean; until then, and on a hit, everyone else sees the default tile. The owner sees their own image with a "being checked" or "not approved" notice.
- Mode off or outside production: nothing changes.
- Each image or text call has 1 minute. A check that ends in the dead-letter queue is held for a person as `check_failed`, like a video's (§4). A person's decision made meanwhile stands.
- **A saved result that never arrived** (`apps/processor/src/review/resend.ts`): the result is saved on the review row first and then sent to the videos API. Every hour the processor sends again, oldest first and 50 at a time, the ones older than 45 minutes that were not taken (`result_settled_at` is empty). The check's own result applies only while the post or picture still waits for that check: a decision, a newer picture and a takedown stand, and a clean result for a post edited since starts a new check of what the post shows now. A result that says "needs a person" alerts the reviewers once, if they were not told. Anything under a child safety case is skipped and not logged.
- **Followers:** a post the check itself clears within 2 days of its date is announced as usual. A later one just appears, with its own date, without a notification or a social post. A person's approval always announces it.
- After 3 failed rounds the result is on the Errors page ("Image check result not applied"); Retry sends it now. The item closes when the result was applied or nothing waits for it any more.

## 9. Rollout

The code ships with mode `off`. After a production release containing every part, an admin sets `shadow`. After about 2 weeks the shadow report is reviewed (hold rate, agreement, misses, p95 latency, cost per video), then the mode goes to `enforce_nsfw` and later `enforce`. Each switch is instant and reversible. Turning review off leaves held videos held, and admin-api's "Release all" bulk action (with undo) releases them.

The switch to an enforce mode also needs the gate of §10, or an admin's confirmation. Nothing turns it on by itself.

## 10. Answers, learning and the gate

People say of each finding whether it was right or wrong, what was missed, and that nothing was missed in a video that passed. An answer changes neither the video nor the review, so it can be given in every state, also while the check only records. Answers are kept in `content_review_answers` (admin-api migration 0076) by a hash of what the finding is about, so they are still there after another check. No model is trained on them.

**What the check does with them**

1. **Not raised twice:** the same words or picture of the same item, called wrong, are not raised again for that category. For severe categories (`REVIEW_SEVERE_CATEGORIES`) only when it was answered by itself and under the current rules. Never when the item was rejected last or has an open report.
2. **Examples:** the second look at a text gets a few answered quotes, right and wrong; for severe categories only right ones. Quotes are kept as long as the item is on the site and go with it. An admin can set a number of days instead (`exampleRetentionDays`; null, the default, is as long as the item).
3. **Suggested limits** (`suggestReviewLimit`): from 20 answers about 5 videos, the lowest higher limit that avoids the most wrong flags, and loses neither a flag a person called right nor a clear violation of the fixed test set (`REVIEW_TEST_SET`, measured with the current version). Never above 0.90 (`REVIEW_LIMIT_SUGGESTED_MAX`): the set is small and made up, and its scores are nearly all 1. An admin accepts it and can take it back; nothing changes by itself. A "wrong" given for several at once does not count here, a "right" always protects.

**About a child, no answer and no limit ever makes the check quieter:** no silencing, no examples, no suggestions. Items under a case are marked unusable by the database and count nowhere.

**The gate** (`reviewReadiness`, checks by the current version only; a new version starts from nothing)

| Needed | |
|---|---|
| Videos checked | at least 100 |
| Held (or would have been) and settled by a person | all of them |
| Held wrongly | at most 2% of all videos checked |
| Passed videos a person looked at | at least 50 |
| Something severe missed | none |
| Something missed | at most 5% of those looked at |
| Checks without an answer | at most 5% |
| The picture check measured on photographs, with this version | yes. Not done yet, so the gate cannot be met today |

A held video is settled by a decision, by one right flag that holds it, or when every such flag is wrong. "Right" given for several at once settles nothing; "wrong" does. A video that passes only because its flag was called wrong still counts as held wrongly. Half of the passed videos are marked for a person to look at (`sample`).

**Test sets** (`apps/processor/eval`, made up, no users' content): run by hand with the "Review eval" workflow before a change of rules or models goes live, never automatically. Two limits: the pictures are drawings, not photographs, and there are no sexual pictures, so they do not say how many of those are caught. None of the four drawn injuries was marked, so there is no evidence yet that harmful pictures are found.
