# Uploads over very slow or broken internet

**When a line breaks, the piece on its way is lost, and only that piece.** So the client sizes its pieces to the line, and
the server says exactly where to go on. Code: `apps/api-videos/src/lib/media/store-arriving.ts` (both targets), `r2-tus.ts`
(our own target), `bunny-tus-store.ts` (Bunny), `TusUploadGate` in `endpoints/video/tus/tusProxy.ts`. Tests:
`apps/api-videos/test/slow-uploads.spec.ts` over `scripts/slow-line`, and `slow-uploads-away.spec.ts` (a sign-in that ends,
a server that goes down, a device away for longer than every retry).

## Why the server cannot keep part of a piece

Cloudflare hands a request to the Worker only when the last byte of its body is there. A piece that breaks never reaches
our code. Measured on QA on 2026-12-28 with `/health`, which answers with the Worker's own clock:

| Request | Last byte sent | Worker started |
|---|---|---|
| HTTP/1.1, 100 KB | 8.1 s | 8.2 s |
| HTTP/1.1, 2 MB | about 8 s | 8.1 s |
| HTTP/2, 2 MB | about 8 s | 8.1 s |
| HTTP/3, 2 MB | 8.1 s | answered at 8.1 s; the same body sent at once: 0.3 s |
| HTTP/1.1, 10 MB | about 20 s | 20.1 s |
| HTTP/2, 10 MB | about 20 s | 20.0 s |
| HTTP/1.1, 40 MB | about 25 s | 25.0 s |

A request that brings nothing for 15 seconds is ended there. Cloudflare's text on
[body buffering](https://developers.cloudflare.com/changelog/post/2026-01-27-body-buffering-settings/) says that the default
only looks at the start of a body; that is not what happens here. Switching it off for a path would also switch off the
firewall's look at the body, so we do not.

**A local server has no edge in front and sees pieces that are lost in reality.** Put `startEdge`
(`scripts/slow-line/edge.mjs`, or `--edge`) in front in every local test of uploads.

## Rules for clients

- **Size a piece by the measured speed: at most 10 seconds of sending, and at most 1/12 of the time the line usually holds**
  once the client knows it. Never under `minChunkSize` (64 KB), never over `chunkSize`. Both are in the answers of upload
  initiate, batch initiate and resume.
- **An iPhone in the background may send larger pieces,** since iOS delays each new one. It goes down to `minChunkSize` when
  pieces fail.
- **Start small, grow as soon as the line holds, halve after a break.** A piece costs about half a second on top of its
  sending (measured on QA through Bunny), so small pieces are slow on a good line.
- **After every break ask HEAD** and go on from the offset it answers. Never start a new upload.
- **Go on only in an upload of the same file.** A video keeps its last upload, also when that one was of another file, and two
  files can have the same size: going on in it makes one video of two. An upload the client made itself always goes on.
  An earlier one that the API names (`tusUploadId`) goes on when the size matches and the SHA-256 of the first and last MiB
  does; without a hash on either side, when the original file name matches. Otherwise the file starts from 0 in the same
  video. For this the client sends `filename` and `filehash` in `Upload-Metadata`, and resume, initiate and batch initiate
  answer them as `tusUploadFileName` and `tusUploadFileHash` (both optional: older uploads have none). Initiate leaves out an
  upload that is known to be of another file. Both are kept on the video's record with the upload and go with it.

How long a piece lasts, on "slow and broken" (128 kbit/s, cut every 20 to 90 s), 6 MiB, 3 runs each:

| A piece lasts | Sent / file |
|---|---|
| 5 s | 1.02 to 1.04 |
| 10 s | 1.06 to 1.11 |
| 15 s | 1.07 to 1.13 |
| 25 s | 1.24 to 1.30 |

## Rules on the server

- **HEAD answers the bytes stored without a gap.** A PATCH at any other offset is 409 with `Upload-Offset`.
- **HEAD waits for a piece that is being stored,** up to 10 seconds. The line can break after the last byte and before the
  answer; the piece then counts. A second PATCH does not wait: it gets 423.
- **A piece is stored in parts of at most 8 MB,** one after another, each held in memory until it is stored. A failed write
  is tried again (3 times) before the client hears of it. A lost connection to Bunny too: we ask Bunny how much it kept and
  send the rest, so the client does not send the piece again.
- **Small parts are joined.** Parts under 1 MiB next to each other become one of about 8 MB. A 2 GB file sent in 32,000
  pieces of 64 KB ends as 280 parts.
- **The upload's gate remembers where the stored bytes end,** so no piece lists the parts. A new gate (after a deploy) lists
  them once.
- **Memory.** An upload holds at most two parts. When more than 6 uploads share an isolate, parts get smaller (1 MB at least).

## An unfinished upload stays 14 days

- **Counted from the last piece that came whole,** or anything else its creator did with it (opened it again, edited its
  details). Every whole piece starts the 14 days again; a piece that broke on its way never reaches us and does not count. Code: `apps/api-videos/src/lib/uploads/keep.ts`, `reaper.ts`.
- **Waiting is not failing.** An upload that waits, or moves slowly for days, is never marked failed and its creator hears
  nothing. The hourly sweep (`lifecycle.ts`) only finishes the ones whose bytes are all here, and moves the ones Bunny
  lost to our own storage (below). The processing check leaves unfinished uploads alone.
- **Marked failed all the same** (its app gave up, or a server from before this rule did): its next piece opens it again.
  While its first bytes are in our storage (`processingIssue.canContinue`) the creator and the admin read "Choose the same video
  file to continue"; only when none of it can be used, "Upload it again".
- **The creator is told 2 days before,** in the app and by push (`uploadExpiring`), when some of the file is here. The
  notice names the last day; nothing goes before that day is over everywhere on earth. A piece after the notice voids it.
  An upload with nothing stored goes after 14 days without a notice.
- **Only what is done is promised.** Removal is the upload reaper's, so it happens only while an admin has automatic
  deletion on (Admin, Stale uploads). In a dry run nothing is removed, nobody is told and no answer names a day: the upload
  just stays and can go on. When deletion is turned on, everything unfinished has at least 2 more days, and earlier notices no longer count.
- **`finishBy`** (a date, `2027-01-11`) is that last day, in the answers of upload initiate, batch initiate, resume and
  `GET /api/videos/:id/upload-status` (`finish-by.ts`). Absent: name no day. The stored parts go with the upload.
- **Upload sessions live 15 days;** after that the copy on the video's record answers.
- **How far each upload came** is in the table `upload_progress` (migration 0194, `progress.ts`), from the moment the upload
  is created: bytes, speed, interruptions, last piece, app and version, why it stopped. No file name, no address, no account.
  The row stays 14 days after the upload finished; it goes at once when the upload is cancelled or removed, or the video or
  its owner's account is deleted. It is written at most every 15 seconds while pieces come and at each interruption, and
  never decides an offset.
- **An interruption is counted when the app comes back** and asks HEAD, once until its next piece. The server never sees the
  break itself, so a pause and going on later counts too. A piece our storage did not take is counted as that.
- **Speed is a piece's size over the time since the request before it ended,** since each piece is handed over at once.

## Readers of the original

A slow upload can leave thousands of parts. The duplicate check hashes at most 500 parts in one delivery
(`duplicates/hash-original.ts`), and the copy for a child-safety case counts the parts it reads against the limit of one
step (`csam/evidence.ts`). Everything else lists and deletes in pages.

## Bunny loses an upload

Bunny can answer 404 or 410 for an upload it had, before our 14 days are over. Every part is in our own storage too, so
nobody starts again. Code: `apps/api-videos/src/lib/uploads/bunny-lost.ts` and `bunny-send.ts`.

1. **It goes on at once.** HEAD, PATCH or the hourly sweep sees the 404 and turns the upload over to our own target, under the
   same upload id. HEAD answers where our copy ends; with a gap in the copy, where the gap starts. The client notices
   nothing but one piece that has to go again.
2. **Bunny gets the file later.** Before the upload counts as complete, the admin job `media.send-to-bunny` is queued, one for each upload. It
   opens a new upload at Bunny and streams pieces of at most 32 MB from storage, about 45 seconds in a step. It asks
   Bunny for its offset first, so a repeated or cut-off step sends nothing twice. When Bunny's own video is gone too, a new one takes its place in
   `media.providers.bunny.ref`. Our video id never changes, and the loser of a race deletes the video it made.
3. **Until Bunny confirms the file,** the record has `bunnyCopy`. While it is there Bunny counts as holding no copy
   (`usableBunnyRef`), so late answers about the lost upload change nothing, the parts are kept whatever their age, and the creator sees the
   normal processing. A copy in R2 can make the video ready meanwhile.
4. **Then the normal processing check starts.**

Trouble at Bunny waits up to 30 minutes between tries. After about a day the job fails and is on the Errors page with
Retry. A gap found when the file is sent asks the creator for the file again. A file Bunny loses after it had all of it,
before the video is ready, is sent again the same way, once.

## What admins see

Admin, Media pipeline, **Uploads** (permission `videos:uploads`): every upload that goes on now or ended in the last 14 days, the
one that moved last first. api-videos `lib/uploads/upload-list.ts` (`/internal/uploads/list`), admin-api `/api/uploads`.

- **State.** Uploading: a piece came whole in the last 2 minutes, also right after an interruption. Waiting for the device: none did. Stopped: it will not go on
  by itself, with the sentence its creator reads. Uploaded: every byte is here.
- **Interrupted.** How often its app came back to go on, a pause included (see `upload_progress` above).
- **Details.** Average speed, the time of the last interruption, the upload id, and the day it is removed after. That day is there only while automatic deletion is on.
- **Copy to Bunny,** when Bunny lost the upload: how far the send is, why it failed, and Retry.
- A video under a takedown is left out for an admin who may not see it.
- The page reads again every 15 seconds while an upload moves.

**Stale uploads** lists what the upload reaper found, one page at a time, from the table `upload_reaper_items` (migration 0195,
`lib/uploads/stale-list.ts`); opening it costs the same however long the list is.

- **Needs a decision** has what waits for a person: warned, would be deleted, and failed. Kept videos and those being checked have their own tabs.
- The result itself stays the object `ops/upload-reaper/items/<id>.json`, which alone decides what the reaper does. Its row is written with it.
- **Every hour, and with "Scan now",** the rows are compared with the stored results by version, and only what differs is read. So
  a row that could not be written is right again within the hour, and a row whose result is gone is removed. A comparison that fails is on the Errors page (`cron:stale-uploads-list`).
- Results from before the table come in the same way, 2,000 at a time. The first opening does it when the hourly run has not
  yet, so nothing is missing, and that one opening takes as long as it used to.
- A result has its reason as a code with values (`packages/shared-types/src/stale-reasons.ts`), which admin says in the page's
  language, and as an English sentence for the logs. The code of an older result is found in its sentence.
- A result and its row go when the video is deleted for good or its owner's account is erased.
- **Delete history** (`ops/upload-reaper/audit/`, `lib/uploads/delete-history.ts`). Each delete keeps a copy of the video's
  record and of Bunny's, to bring it back by hand. The copy goes when its owner's account is erased, and someone who uploaded
  for another account is taken out of it; what was deleted, when and why stays. A copy a takedown needs waits until no case
  needs it. The hourly run handles those, and goes once through what was stored before, 500 at a time, for accounts erased
  earlier. A failure is on the Errors page (`cron:upload-delete-history`).

## Limits on the way

| Where | Limit | What it means for a piece |
|---|---|---|
| Cloudflare, request body | handed over whole; 100 MB per request | a piece that breaks is lost; pieces are at most 64 MiB |
| Cloudflare, silence | 15 s without a byte ends the request (measured) | the client asks HEAD and goes on |
| Durable Object | a new version of ours restarts it | a piece being stored at that moment is sent again |
| Durable Object, body sent out | 100 MiB | parts to Bunny are at most 8 MB |
| Our rate limits | none on TUS PATCH and HEAD; pieces do not count as uploads | 32,000 pieces are fine |
| Sign-in token | read when a piece is handed over | the next piece needs a valid one |
| Bunny | no smallest piece found down to 64 KB | |
| Media Worker | R2 reads per request, 10,000 by default | set to 100,000 |

Sources: Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/).

## Cost

R2 takes $4.50 for a million writes. 100 GB in large pieces is 12,500 parts, about 6 cents. A 2 GB file in pieces of 64 KB is
32,260 writes, about 15 cents, and as many reads for the joining, about 1 cent.

## Measured

In workerd behind the edge, `scripts/slow-line` at 20 times the speed (the good line at its own speed). Pieces sized by speed,
except on the good line.

| Line | File | Time | Sent / file | Breaks | Parts |
|---|---|---|---|---|---|
| Very slow | 2 MiB | 14.8 s | 1.00 | 0 | 32 |
| Slow and broken | 6 MiB | 24.7 s | 1.00 | 7 | 95 |
| Slow and broken, silent cuts | 4 MiB | 28.6 s | 1.05 | 6 | 63 |
| Comes and goes | 16 MiB | 20.1 s | 1.01 | 2 | 2 |
| Slow and broken, to Bunny | 6 MiB | 25.4 s | 1.02 | 8 | 95 |
| Slow and broken, Bunny loses it at 3 MiB | 6 MiB | 27.1 s (before: never, 404 from there on) | 1.04 | 10 | 96 |
| Slow and broken, pieces of 5 MiB | 6 MiB | never: 0 bytes kept | | 6 | 0 |
| Good, pieces of 64 MiB | 40 MiB | 7.4 s | 1.00 | 0 | 6 |

On QA, 1.5 MB at 300 kbit/s with a cut every 10 s: pieces of 1 MB never (0 bytes after 10 breaks), 256 KB in 66 s and 1.09
times the file, 64 KB in 85 s and 1.14 times.

Whole videos on QA over the lines of `scripts/slow-line` at their real speed, with a client that follows the rules above
(`apps/web/e2e/seed/slow-upload-trial.ts`, 2026-12-28). Every video played afterwards and the offset never went back.

| Line | File | Time | Sent / file | Breaks |
|---|---|---|---|---|
| Very slow (64 kbit/s) | 0.58 MB | 99 s | 1.02 | 0 |
| Slow and broken (128 kbit/s) | 1.42 MB | 139 s | 1.12 | 2 |
| Slow and broken, silent cuts | 1.50 MB | 202 s | 1.07 | 2 |
| Comes and goes (1 Mbit/s, 1 minute on, 2 off) | 10.4 MB | 374 s | 1.02 | 2 |
| Slow and broken, 3 files at once | 3 × 0.57 MB | 140 s | 1.16 | 7 |
| Slow and broken, device away for 60 s | 0.92 MB | 153 s | 1.15 | 1 |

A line of 1 Gbit/s, 64 MiB, median of 3: our target 1.98 s (64 MiB pieces) and 2.16 s (5 MiB), Bunny 2.21 s (5 MiB).

## The website

How the upload page behaves on such a line, and which file does what: `apps/web/src/lib/upload/README.md`,
"Slow and broken internet".
