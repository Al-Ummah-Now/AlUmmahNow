# CSAM response (platform side)

Owner brief: 2026-11-14. Decisions on 2026-11-14:
- Retention: at least 365 days after the report. It is configurable longer, never shorter. A legal hold never expires.
- Intake: the admin pastes the alert, and a signed webhook for Cloudflare "Trust and Safety Blocks" also feeds it. Unknown payloads only flag the admin.

Cloudflare's **CSAM Scanning Tool** is on for `alummahnow.net` and `alummahnow.org`. It hashes images served through those zones. On a match it blocks the URL and emails the matched file paths, once a day. **It does not report to NCMEC.** Under 18 U.S.C. § 2258A we must report to the NCMEC CyberTipline and preserve what we reported.

This spec covers what the platform does from the match to the report.

| Part | Where | What |
|---|---|---|
| Intake | admin-api `/api/csam/*`, admin-web `/moderation/csam` | paste or webhook, then a case; super admins only |
| Mapping | api-videos `lib/csam/resolve.ts` | URL → item and uploader |
| Takedown | api-videos `lib/csam/contain.ts`, job `csam.contain` | hide at once, keep encrypted evidence, purge every copy, ban the uploader |
| Evidence | api-videos `lib/csam/evidence.ts`, bucket `al-ummah-now-csam-evidence[-qa\|-stage]` | encrypted, access-restricted, legal hold |
| Freeze | admin-api, Auth moderation requests | revoke sessions and suspend the Auth account |
| Report | admin-web case page | CyberTipline checklist, pre-filled facts, "Reported" with the report ID |
| Audit | admin-api `csam_access_log` | every view, download, mapping, hold and report |

## 1. Who can see it

Only **super admins** (`isSuperAdmin`, shared `roles.ts`) can see the CSAM pages, the cases, the evidence and the access log. No permission, role or channel role grants it, and that includes `users:manage` and `content:delete`.

- admin-api checks super admin on every `/api/csam/*` route.
- These are also step-up routes (`STEP_UP_ROUTES`), so they need a fresh sign-in:
  - intake, hand mapping and takedown retry, which take an item down and freeze an account the way a ban does;
  - "Reported", which starts the retention clock;
  - evidence downloads, legal-hold changes, the retention setting and the webhook secret.
- A hand mapping cannot be checked against the URL, because the URL did not resolve. The access log keeps exactly what was chosen: the item, the image path and the uploader.
- The videos ban of a case has no reason, and "System" as its author when the webhook opened the case. The reason of the Auth requests is neutral (`Trust and safety action (ref <case id>)`), and only super admins see these requests in the videos admin. Only `csam_cases` links an account to a case.
- While a case is open, only a super admin may unban its uploader, or delete, restore or purge the account's data.
- api-videos `/internal/csam/*` sits behind the internal API key. Only admin-api calls it, after its own checks.
- The admin jobs list hides the parameters of `csam.contain` jobs from anyone who is not a super admin, and only a super admin can retry one.

## 2. Intake

**Paste.** The super admin pastes the email, a list of paths or URLs, or one URL at `/moderation/csam`. `scanCsamUrls` (shared-types `csam.ts`) pulls out up to 200 of our URLs: only a token that starts with one of our hosts counts, never a host named inside another URL. What opened no case is listed back with the reason (not one of our sites, a console page, a port, not a URL).

**Webhook.** `POST /webhooks/cloudflare/notifications` on admin-api, which is public. The request must carry `cf-webhook-auth` with the webhook secret, and anything else gets a 401.
- A super admin generates the secret on the CSAM settings page (step-up, audited). It is shown once.
- admin-api keeps only its SHA-256 (`csam_settings.webhook_secret_sha256`) and compares in constant time. Generating a new secret replaces the old one.
- No Worker secret is involved, so the owner can rotate it from the page.

What the webhook does with a payload:
- If the payload names one of our URLs, it opens cases exactly as a paste does.
- Any other payload, of an unknown type or carrying no URL, opens no case. It only flags the admin (Errors page, `csam-webhook:<hash>`) with the payload's alert type and size, never its body.

Each URL becomes one **case**. A URL that already has an open case is attached to that case and starts nothing new. The case id is a random UUID.

## 3. Mapping a URL to an item

`parseCsamUrl` reads the URL. `resolveCsamUrl` then looks up the rest:

| URL | Item | Uploader |
|---|---|---|
| `media[.qa\|.stage].alummahnow.*/pub/<video>/<rev>/<file>`, `/priv/<token>/<video>/…` | the video (`video`, or `video_thumbnail` for `thumb*.jpg`) | video `userId` |
| `vz-*.b-cdn.net/<video>/…` (Bunny Stream) | the video | video `userId` |
| `images.alummahnow.*/thumbnails/<video>/…` | the video's custom thumbnail | video `userId` |
| `images.alummahnow.*/community-posts/<channel>/<file>` | the post that shows it (the channel's posts are scanned) | post `userId`, else the image index |
| `images.alummahnow.*/<id>_avatar.<ext>`, `_cover` | an avatar or cover, found in `image_owners` | whoever uploaded it |
| site pages `/video/<id>` (also `/video?vid=<id>`), `/shorts/<id>`, `/embed/v/<id>`, `/thumb/<id>.jpg`, `/og/v/<id>.jpg`, Studio and analytics pages of one video | the video | video `userId` |
| site pages `/post/<id>`, `/channels/<id>?post=<id>`, `/@<handle>?post=<id>` | the post (the channel from the URL, else the search index or the post's location record) | post `userId` |
| `?comment=<id>`, `?commentId=<id>`, `?lc=<id>` or `#comment-<id>` on any of those, and `/embed/comments/<id>#comment-<id>` | **the comment** (`comment`), on the video or the post | the comment's author |
| `/live/<id>`, `live[.qa\|.stage].alummahnow.net/hls/<session>/…` | the live stream (`live_stream`) | stream `userId` |
| short links `alummahnow.link/v\|s\|p\|e/<id>` | the video, post or live stream | as above |
| scholar sites `/<lang>/watch/<id>`, `/<lang>/posts/<id>` (`<slug>.alummahnow.org` and own domains, looked up in the site host index) | the video or post, when it is on that site's channel | as above |

**Hosts.** Site pages count on `videos.`, `www.` and the apex, in every environment (`qa.`, `stage.`), on `.net`, `.com` and `.org`. The check is anchored, so look-alike names (`alummahnow.net.example.com`, `evil-alummahnow.net`) and other ports are refused. Any other name in our zones is ours too (`cms.`, `auth.`, …), except the admin and status consoles. A page of someone else's domain is refused unless the site host index holds that domain.

**A comment URL never acts on what it is on.** One function (`csamUrlPart`) decides it for every host and shape, short links, scholar sites and files included, before anything else. When the comment it names is gone, or it names comments without saying which (`#comments`), the case stays unmapped.

**Ours, but no single item** (a channel, playlist, profile, search, a file we do not know, a page that names two items, a malformed path): the case opens as unmapped.

Optimizer URLs (`/_next/image?url=…`, `/cdn-cgi/image/<opts>/…`) are unwrapped first. Only our own hosts are unwrapped. An encoded slash or dot segment makes a URL unmappable.

**The image index.** `image_owners` lives in SEARCH_DB (migration 0037). Avatar and cover paths carry only a random id, so every upload records who uploaded the image: profile and channel avatars and covers, post images, GIFs and link-preview copies.
- The `images.index-owners` job fills the index from the images already stored. The 10-minute cron queues it once if it never ran; a finished run is remembered (`search_meta`), so it never starts again by itself. It works 50 records at a time through the admin-jobs queue and goes on where it stopped; the Jobs page shows how many images it has indexed.
- Account erasure deletes the account's rows.
- A takedown deletes the row of each image it deletes.

**Unmapped.** If a URL cannot be mapped (a channel page, an image nobody indexed), the case opens as `unmapped`. Nothing is taken down until a super admin maps it by hand: a video id, a channel and post, or a profile or channel image field. The hand mapping is checked against the stores.

## 4. Takedown and evidence

**At once** (`hideNow`, inside the intake request):
- A video gets the `csam` hold. Every API surface stops serving it at once, and its media starts moving to the private bucket.
- A post is set to status `deleted` and leaves its channel's index.
- An avatar or cover field is cleared.
- A comment is marked deleted. The video or post it is on, and the replies other people wrote, stay as they are.
- A live stream is ended and hidden, and gets the `csam` hold.

Every touched record keeps a `csamTakedown` mark (case id, time, the removed URL). Nothing is deleted at this point. The matched URL and the image URL are purged from the Cloudflare cache.

**Job `csam.contain`** (admin-jobs queue, resumable phases, retry with backoff, DLQ):

| Phase | Does |
|---|---|
| `plan` | Seals snapshots of the records (video, post, channel, the uploader's profile) and lists the files to keep. |
| `copy-public` | Copies the files viewers could fetch, encrypted: the matched file, the R2 thumbnail, the custom thumbnail, all of a post's media and the files made from it (share cards). |
| `purge-public` | Deletes every R2 rendition (both buckets) and every image file of the item. That means the matched file plus the item's own uploads: `/community-posts/<channel>/…` for a post (all its media, and the files made from it), `/thumbnails/<video>/…` for a video. A record can name another account's file, and that file is never deleted. Purges the Cloudflare cache (prefix and URLs, every size), and Bunny's edge when `BUNNY_API_KEY` is set. Removes the index rows. |
| `copy-source` | Copies the original upload (from our kept original, else Bunny's best file), encrypted, up to 96 MiB per delivery. |
| `purge` | Deletes the video record, its side records, the original, the Bunny Stream video and its notifications. A post is deleted for good. |
| `ban` | Bans the uploader on videos (`videos_bans` and the holds job) and writes the final manifest. |

The order guarantees that nothing is destroyed before it is kept. The job's row is written before anything is hidden: from then on no account erasure takes another part of that media (`lib/privacy/erase-targets.ts`). A part being deleted at that moment is waited for. A record an account erasure deleted is resolved, copied and purged by what the erasure wrote down before (ids and media paths; the media itself goes 24 hours later at the earliest), held for the case (a comment's by its author, a stream's by the stream). A comment is also copied as the case found it (`media_erase_targets`, kind `comment`, before it is hidden), because its author's erasure, or that of what it is on, takes its text at once; the copy goes when the comment's own text does, after the evidence has it. A case on an erased profile's image names no account and bans none (the image alone is kept and deleted). The purges of deleted videos, channels and posts wait for an open case too, and it for them. The evidence list then says when the record was erased, and between when and when some of its media was deleted, or that it was kept. The public copies go first, so the window during which a stray public URL still answers stays short. **Live recordings** (`lib/csam/recordings.ts`). A self-hosted recording is copied as one playable file (the best rendition's init segment and its segments, in order) with the public files, then every object of the session is deleted and its CDN prefix purged. A Bunny recording is copied from Bunny's best file, then deleted at Bunny. The stream's record is marked before it is ended, so ending it removes nothing first. Ending it publishes no recording and starts no review either. Every step of the job first checks that the stream is hidden and marked (it hides it again, or fails and is flagged); a moderator's restore changes nothing while any hold is on it, and the live edge serves nothing of a marked stream. A stream whose record is not there is listed as missing in the case. A file Bunny is still writing is not copied. A copy comes with a list of the segments it holds (key and etag, kept beside it); a segment is removed only when a list holds it, or holds the same moment in another rendition, asked again as it is removed. Before a recording is removed its copy must be whole: a recording that turns up after the plan, or segments that came in after the copy, send the job back to copy them. A step reads at most 600 objects, starts no new chunk after a minute and deletes at most 200,000 objects, then continues in the next one; a recording in objects too small for that (more than 600 in one 8 MiB part) is left to a person. A recording that cannot be copied is never deleted: the step fails, is retried with backoff, and the case says what to do (wait for Bunny to finish processing, or download it, keep it with the case, delete it there), then Retry. Once it is gone from its source, the retry finishes and the manifest lists it as missing.

A takedown never goes through `admin_deletions`, so no admin can restore it. Nothing lifts the `csam` hold.

The job's last failed attempt flags the admin on the Errors page, key `csam-contain:<caseId>`.
- The flag links to the case page. The flag itself has no Retry, because any admin can open the Errors page. A super admin retries from the case page (audited), and a success resolves the flag.
- `SERVICE_RETRIES` never lists a CSAM path.

The case page shows the job's phase and result.

**Evidence store.** The bucket is `al-ummah-now-csam-evidence[-qa|-stage]`, bound to api-videos as `CSAM_EVIDENCE`. It is created by `ensure-resources.ts`, never public, and has no lifecycle rule.
- Each file is `cases/<caseId>/<name>.bin`. The file is split into 8 MiB plaintext chunks, and each chunk is sealed with AES-256-GCM: `iv ‖ ciphertext ‖ tag`. The additional data `csam/<case>/<name>/<index>` binds every chunk to its case, file and position.
- Large files go up as R2 multipart uploads, one part per chunk.
- `manifest.bin` is sealed too. It lists every file with its source, size, content type, the SHA-256 of each plaintext chunk, the key version and the copy time, plus the files that could not be found.
- The key is `CSAM_EVIDENCE_KEY` in Secrets Store (`csam-evidence-key[-qa|-stage]`), formatted `<version>:<base64 32 bytes>[,…]`. New evidence uses the highest version. **Rotation adds a version and never removes one**: removing a version makes that evidence unreadable.
- Downloads go through admin-api (super admin, step-up, audited) to `GET /internal/csam/cases/<id>/files/<name>`. Each chunk is decrypted and checked against its hash as it streams, and a tampered chunk stops the download. The response is always `application/octet-stream` as an attachment, with `nosniff`, `no-store` and a sandbox CSP. It is never shown inline.
- **Erasure, backfills and repairs never touch it.** No privacy or erasure module, search or ownership rebuild, thumbnail repair or media sweep names the bucket, and `test/csam.spec.ts` fails if one ever does. The only paths that delete from it are the retention sweep and `DELETE /internal/csam/cases/<id>/evidence`, which admin-api calls only when the sweep allows it.

## 5. Freezing the uploader

At intake, once the case is mapped, admin-api does three things:
1. It bans the uploader on videos. The `csam.contain` job's `ban` phase does the same, idempotently.
2. It files two Auth moderation requests through `authModerationQueue`: `revoke_sessions` and `suspend_account`. Auth's admins approve them, as with every Auth moderation request (docs/admin/AUTH_MODERATION_REQUESTS.md).
3. Until both are approved, the case shows them as pending.

For a profile image whose videos profile was erased, only step 2 is done: the case names no uploader, nothing is written about the account on videos, and the account (from the image's own upload row, told to the intake request) is kept with the case's freeze only, with its sign-in email at that time. The report facts show it from there (§6). Erasing the profile therefore does not keep anyone from being suspended.

A failed request flags the admin (`csam-freeze:<caseId>`) with a Retry.

## 6. Reporting to NCMEC

The case is flagged on the Errors page as `csam:<caseId>`, "Report to the NCMEC CyberTipline". The case page holds the checklist:

1. **Open the CyberTipline** ([report.cybertip.org/reporting](https://report.cybertip.org/reporting), `NCMEC_CYBERTIPLINE_URL`).
2. **Incident facts**, pre-filled from the record with a copy button on each (`CsamReportFacts`):
   - the matched URL;
   - when it was detected (UTC);
   - the item kind and id, and when it was uploaded;
   - the uploader: account id, email, display name, handle, channel id and name. The email is the sign-in account's, read by user id, with its source (`auth`, `deleted_account` for an account deleted but not purged yet, `none`, `unavailable`).
   - The platform does not collect IP addresses, so that field says so for the reporter to state.
3. **Files.** The evidence list (names, sizes, types). The reporter attaches the files the form asks for from the downloads (step-up, audited).
4. **Confirm the report.** "Reported" asks for the CyberTipline report ID and the time it was sent. This sets the case to `reported`, starts the retention clock and resolves the `csam:<caseId>` flag.

## 7. Retention and legal hold

- The setting is `csam_settings.retention_days`: default 365, accepted range 365–3650 (`validCsamRetentionDays`). Only a super admin can change it, with step-up, and the change is audited.
- `reported_at` is set once. A later "Reported" may correct a mistyped report ID but never moves the time, because moving it earlier would bring the deletion forward.
- A case's evidence may be deleted at `reported_at + retention_days` (`csamRetainUntil`). That never happens before a report, and never while the case is under a **legal hold**, which any super admin can set or lift with a reason (audited).
- A daily sweep in admin-api deletes due evidence through api-videos. It keeps the case row and its access log, marks the case `closed`, and records the deletion in the log.

## 7a. Child safety reports

Anyone can report an item for child safety: signed in from the report buttons and `/report`, signed out from `/report` (the apps link there).

- **The queue.** Open child safety reports come first on the Moderation page and in the reports queue. A report alone hides, removes and freezes nothing.
- **The alert.** The report and its row in `child_safety_alerts` (REPORTS_DB, migration 0053) are written in one transaction. `deliverChildSafety` (admin-api `lib/moderation/childSafety.ts`) raises an Errors page item right after a guest report and on the 5-minute cron until it is done. One per item while it is open; above five an hour, one item for the rest of that hour. It names the item and nothing else. These items and the cases' own (keys `child-safety-*`, `csam:*`, `csam-*`) are seen and acted on by super admins only, in every list, count, search, live notice and reference lookup of the Errors page and in the `prod-errors` report. Their emails go to each super admin of the staff list (`admin_staff`) in that person's email language, never to the error address or the support inbox: when an item is new or comes back, production only, with what kind of thing it is and a link to the admin and nothing else (`lib/moderation/safetyMail.ts`, on the contact mail queue). An item is resolved when its cause is: the last open report is decided, or the failing copy works. An alert filed under a channel's @handle moves to the channel's id and is raised again under it.
- **The kept record.** The item's records (never its media) are sealed into the evidence store under `reports/<type>/<id>/`, so they stay if the item is deleted or the account is erased (api-videos `lib/csam/reportEvidence.ts`). A chat message is kept when a signed-in reporter could read it, or anyone can. Super admins download it from the report (step-up, logged).
- **Opening a case.** The report page of a super admin fills in the intake with the item's page, and only when that page maps to exactly that item (`lib/moderation/intakeUrl.ts`). A person still sends it.
- **Signed-out reports** store no name, email, address or identifier. Attempts are counted per network and per item under keyed hashes deleted within two days (`lib/guest-report-limits.ts`). Every well-formed report is answered the same way, and nothing is looked up for the answer.

- **Retention** (admin-api `lib/moderation/retention.ts`, daily). Reports sent without an account are deleted a year after their decision. An item's kept record, with its signed-out child safety reports, is deleted at least a year after the last report about it was decided (the case evidence's setting when longer), and never while a case about the item is open. Kept records are exempt from account erasure (legal obligation, `docs/compliance/GDPR.md`). Media is not copied before a case opens.
- **Items under a takedown** are shown to super admins only. A case stores its item (`item_type`, `item_id`); everyone else sees a row that says it is under review by the child safety team: no title, text, owner or channel, nothing its reports or moderators wrote, and only Dismiss (`lib/moderation/takedown.ts`). A video, post, comment or stream stays so after its case is closed; a channel (a case about one of its images) only while the case is open. They find it by its id only, never by those words. Its admin page and every change to it answer 403, and the admin lists (channels, videos, comments, posts, live sessions, Recently deleted), pickers, audit names, the video review queue (its list, counts and every route of a review: 404) and AI moderation flags (its own and those on it) leave it out.

## 8. Audit

`csam_access_log` (REPORTS_DB) records every action on a case: actor, action, case, detail and time. The actions are opening the case, viewing the manifest, downloading a file (by name), mapping by hand, retrying, setting or lifting a hold, reporting and deleting evidence. Settings changes are logged too.
- The log is append-only: no route edits or deletes it.
- Account erasure does not touch it. The actor is a super admin's id, kept for the record of access.
- The case page shows the log.

## 9. Cloudflare dashboard steps (owner)

Webhook destination (once per account):
1. Cloudflare dashboard → **Manage Account → Notifications → Destinations**.
2. **Webhooks → Create**.
3. **Name**: `Al Ummah Now CSAM intake`. **URL**: `https://admin.api.alummahnow.net/webhooks/cloudflare/notifications`.
4. **Secret**: on the videos admin go to **Moderation → CSAM → Settings → Generate webhook secret** (super admin, fresh sign-in). Copy the secret it shows once and paste it here. Cloudflare sends it in the `cf-webhook-auth` header.
5. **Save and Test**. The test payload has no URL, so it shows up as a flag on the Errors page ("Cloudflare notification without a match"). That is the signal that the webhook works. Dismiss it (super admins see it).

Notification (once per account):
1. **Notifications → All Notifications → Add**.
2. Pick **Trust and Safety Blocks** (alert type "New Blocks"), with no zone filter so both zones are covered.
3. Under **Webhooks**, choose `Al Ummah Now CSAM intake`. Keep the email so the daily CSAM email still arrives.
4. **Save**.

Cloudflare documents no CSAM-specific notification type. The daily email remains the record of every match, so paste it whenever a block arrives that the webhook did not open as a case.

## 10. Tests

Tests use **synthetic placeholders only**: short ASCII strings and zero-filled bytes, never a real image, hash or hash list.
- `apps/api-videos/test/csam.spec.ts`:
  - URLs, extraction and retention;
  - encryption (round trip, AAD binding, rotation);
  - mapping and the backfill;
  - a full video takedown (evidence complete, unreadable at rest, decrypted downloads, purged everywhere, banned);
  - tamper detection;
  - takedown without a key (hidden, nothing destroyed, flagged, then Retry);
  - post and avatar takedowns;
  - request validation;
  - the erasure guard.
- admin-api and admin-web carry their own tests for super-admin gating, step-up, audit, webhook signatures, the retention rules and the checklist.
