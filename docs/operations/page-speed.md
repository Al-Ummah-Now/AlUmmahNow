# How long a page waits for storage

The database and the buckets are in one place; the API runs near the visitor. Every wait for storage therefore costs the distance once: about 60 ms from the east of North America to storage in the west, 150 ms or more from Europe. What makes a page slow is not how many reads it does but **how many wait for one another**.

A database's region is only a rough label. Where each one really runs is on the admin's Status › Checks page (read when the page opens, nothing stored), and in the log of every release's migration step (`d1-migrate.ts`). By hand, for QA: read `served_by_colo` in the answer of `wrangler d1 execute <database> --remote --json --command "SELECT 1"`: the QA databases say `WNAM` and run in Dallas. Placing the API by the label (Seattle) made it no nearer to them than Newark is, and added the way there to every answer.

- Reads that don't need each other's answer start together (`Promise.all`), also when one of them is only for a check further down.
- What every request needs (brand text, restore windows, feature switches, categories) is read together before the first answer of an isolate: `loadRequestSettings` in `apps/api-videos/src/index.ts`, called beside the brand settings through `besideFirstRead` of `withTenancy`.
- What an isolate keeps belongs to the **binding** it was read from, never to `env`: the API builds a new `env` object for each request, so a copy kept by `env` is never found again.
- Reads about a video start only after the caller may open it (`videoReadAccess`), including reads done ahead (`readCreditsAhead`).
- A promise of one request is never handed to another: Workers refuses that. Keep the value, not the promise.
- A lookup per item is one query for all items: `signBunnyUrlsInText` asks once for the owners of all copies in an answer.
- A page doesn't ask twice for one thing: `GET /api/videos/:id` sends the channel's scholar site with the video (`channelSite`), so the watch page needs no second call. `null` = no live site; the field is left out when the site or the channel could not be read, and the web then asks `GET /api/sites/by-channel/:channelId` as before. Both use the same rule and the same one-minute copy of the site index (`lib/sites/canonical.ts`). Lists and the editor's view don't carry it.
- Read a ranked list in steps when the first step usually decides: a guest's featured video comes from the first 16 ranked videos when 5 of them qualify, and the other candidates are read after the answer, for whoever comes next. Signed-in viewers need them all and get them at once, as before (`lib/ranking/featured.ts`).
- The last resort of the featured video (nothing recent enough) reads the newest four, and the other candidates only when none of the four fits. It gives the video that reading all of them gives.

## The featured video for guests

Which video guests get is kept for at most 60 seconds, per surface, language and brand: in the isolate and at the edge (`lib/ranking/featured-kept.ts`). Only its id is kept, never the record or the answer.

- **Checked on every request.** The pins, the never list and the video's own record are read as they are now, at the same time. A new, changed, expired or removed pin counts at once, and so does a video that is private, unlisted, removed, taken down, scheduled or back in review (`isVideoPubliclyVisible`). A choice that fails is made again for that request.
- **Not for everyone.** Signed-in viewers, requests whose token failed, and guests with a "Not interested" list neither read nor fill it.
- **Made once.** In its last 15 seconds one request makes the next choice after its own answer. When there is none, one request of an isolate chooses and the others wait for its value for up to a second, then choose for themselves.

`test/featured-kept.spec.ts` has a case for each way a video can disappear. Add one there for a new rule.

## The lists of Shorts and videos

`GET /api/shorts` and `GET /api/videos` need the whole record of each video they show, one bucket object each. Order and pages come from the index on every request; the records of public videos are kept at the edge for an hour (`lib/listedVideos.ts`, shared by both lists and by every viewer).

- **Checked on every request.** A kept video is used only with the visibility mark and the index version it was kept with (the rule of `lib/videoCards.ts`). A write that makes a video private, deleted, hidden, held, scheduled or processing moves the mark before it reaches the bucket; an edit, an age limit or a new rendition is a new version. If the marks can't be read, or the index waits for a repair of that video, the record is read.
- **Every write of a video record moves its version**, and no writer has to remember it: each Worker wraps the bucket once where its events come in (`withSearchSync` in api-videos, `withIndexedVideos` of shared-types in admin-api and the processor). If the index cannot be written, a repair waits for the video, and without that a queue message; lists read the record until the repair is done, for visitors and signed-in viewers, in one channel and in all. The same write gives the search document its version, because Home trusts the index only while both agree. The write and its rows are finished together even when the connection closes between them. `pnpm check:video-writers` runs in CI: it fails for a Worker that binds the bucket and does not wrap it, unless it is listed there with each place that names the bucket and the reason.
- **What moves a mark.** A write that leaves a video not public, unless what it replaces was not public either: then nothing of it can have been kept, and the write goes through only over that very record (`nothingPublicReplaced` in `packages/shared-types/src/discovery-visibility.ts`). Until 2027-01-01 each step of an upload moved one of the 256 marks, so an import emptied everything that was kept. A delete always moves it.
- **For everyone alike.** Comments, file names and the reason of a failed upload are never kept. A signed-in viewer with a role on the video's channel gets the record itself.
- **Channels and uploaders are read each time**, so a suspended channel's Shorts are gone at once. They are asked for beside the videos, by the channel the index names.
- **No spare reads.** The Shorts list takes more rows from the index than it shows, and reads a spare one only when a video drops out.

Cost: one list call on the settings bucket for the marks for each answer that is not itself kept (a list call costs about as much as 12 reads), against 12 to 29 reads saved. No new table, column or binding.

`scripts/measure-list-reads.ts` (in `apps/api-videos`) shows waits, reads and time with production's delays, 150 to 550 ms for a bucket read, six at once:

| Page | Before | First visit | Next visit |
|---|---|---|---|
| Shorts, 12 | 2864 ms, 4 waits, 39 calls | 1595 ms, 2, 23 | 801 ms, 2, 11 |
| Shorts after one | 2947 ms, 5, 40 | 1593 ms, 2, 23 | 801 ms, 2, 11 |
| Videos, 12 | 1508 ms, 3, 19 | 1268 ms, 2, 20 | 641 ms, 2, 8 |
| Home's rows | 838 ms, 3, 4 | 601 ms, 3, 4 | 598 ms, 3, 4 |

`test/list-reads.spec.ts` has a case for each way a video can stop being public. Add one there for a new rule.

## A playlist's page

`GET /api/playlists/:id?includeVideos=true` shows each video from its whole record, one bucket object each. A list of 110 videos read 110 objects, six at a time: about 8 seconds (production, 2027-01-02). `lib/playlistItems.ts` keeps what was made from the records, one object per playlist in the settings bucket, so every location and every viewer shares it.

- **Checked on every request**, by the rule of the lists above: an item is used only with the visibility mark and the index version it was kept with. What is private, unlisted, removed, hidden, held, scheduled or processing is gone with the write that makes it so; an edit, an age limit or a comment is read again, that one video only.
- **The playlist is never kept.** Its name, its privacy, who may open it and the order of its videos are read each time. Blur-women, the site's comment switch and the signed playback addresses are applied after, for the viewer who asks. Whether a category is for kids, and whether those rules are on, is compared with what the item was made under; if it changed, the video is read again.
- **Nothing is kept** for a private playlist or a library list (Watch later, Likes), nor of a video that is not public, nor an item over 32 KB. One playlist keeps 2 MB at most, from its first video on; from the first one that no longer fits, each is read every time.
- **Not for long.** An item holds likes and published comments, so it is used for 24 hours at most. An hourly sweep removes each object whose oldest item is that old, so nothing stays in storage for more than about 25 hours. What left the list or is not public any more goes with the next visit's write. The erasure of an account drops everything: it leaves a mark first, and a request that began before the mark removes what it wrote; if that request ended too early, the sweep does it.
- **Automatic order** is worked out from the index. Before, a list whose order was due (every ten minutes) read every record to sort, even for a request without its videos.

110 videos, production's delays, six at once:

| Request | Before | First visit | Next visit |
|---|---|---|---|
| With its videos | 7978 ms, 110 video reads | 8258 ms, 110 | 1630 ms, 0 |
| With its videos, order due | 8677 ms, 110 | 8568 ms, 110 | 1630 ms, 0 |
| Without its videos, order due | 8069 ms, 110 | 798 ms, 0 | 798 ms, 0 |

A first visit is the first after 24 hours or after a release, which starts new marks. `test/playlist-reads.spec.ts` counts the reads and has a case for each way a video can disappear. Add one there for a new rule. `GET /api/playlists/:id/queue` still reads the record of each video.

## Home's snapshot and the marks

The snapshot carries the mark of each video it lists; a video whose mark has moved is read. Two things moved many at once (production 2027-01-01, 07:26 to 07:46 UTC: 107 reads for one answer): an import, see above, and a release, which starts new marks for everything. After a release the first request still reads the videos, and then writes the new marks into the snapshot, so nobody else does. Before, each location read them again every minute until the next build, up to 30 minutes.

In the 2 to 3 minutes around a release, until the new version has reported and two minutes have passed, no mark is trusted and every request reads. That stays: an old isolate may still be writing by the old rule.

| Home, 12 in a row, 80 videos checked | Before | After |
|---|---|---|
| Import running, first visit | 3326 ms, 44 video reads | 598 ms, 0 |
| Import running, next visit | 4447 ms, 61 | 595 ms, 0 |
| After a release, first visit | 5448 ms, 80 | 5459 ms, 80 |
| After a release, next visit | 5435 ms, 80 | 597 ms, 0 |

Measured with `scripts/measure-list-reads.ts`. `test/visibility-marks.spec.ts` holds the rule: overlapping writers that die at any step, and after each storage call nothing kept may stand for a video that is not public. Each of admin-api and api-videos judges a video by its own version's rule, so a change of what counts as public, in either direction, needs both on the same version: release them together, and never roll back one alone. While the two differ for a moment in a normal release, no mark is trusted.

## The start of an instance

Cloudflare starts a new instance of the API when no running one is free, after a release, and after a quiet time. The first requests wait for it, and no log says so: the API's own time begins after the start. On QA those answers came 480 to 600 ms late (December 30, 2026). A start downloads the Worker, parses **all** of its code, and runs the top level of every module.

- **No `import()` of our own code.** The Worker is one file, so it is parsed at the start either way, and a module that anything else imports normally runs at the start too. The bundler also wraps the module, and all it needs, in functions, which costs more than it saves. The lint refuses it. Where it was there to avoid two modules importing each other, the higher one registers its function in `lib/late.ts` instead: in circles a value used while loading is silently `undefined` in the bundle.
- **Data is not code.** A large table goes into a `.txt` file: it is uploaded beside the code and never parsed (`lib/prayer/cities.data.txt`). It still counts towards the download.
- **Nothing dear at the top level of a module.** Number and date formats (`Intl.*`) take milliseconds the first time: make them when they are used. `apps/api-videos/test/start.spec.ts` fails when loading the API makes one.
- Size and wrapped modules are checked on every pull request (`docs/release-pipeline/WORKER-SIZE.md`). There is no limit on the time, because it varies: `wrangler deploy` prints it as "Worker Startup Time".

## Tried without a gain

- The website's server reading the API through a service binding, not its public address (QA, December 30, 2026). 60 rounds before and after: Home loads still waiting more than 400 ms after the API was done, 15 of 98 and 18 of 110; reads missing at the 1.2 s limit, 8 and 7 in 120 loads. So those waits do not come from using the public address. Removed.
- QA's videos API without its place in Dallas (December 30, 2026). 60 rounds each, warm loads of Home, with the place and without: answers more than 300 ms late after the API was done, 20 of 533 and 23 of 548; Home ready to render in 297 and 327 ms (median), 858 and 849 ms (slowest tenth). The API's own time for the five reads was 85 and 184 ms (median), 317 and 526 ms (slowest tenth). So the late answers do not come from the place. It stays.
- A lighter start of the API (QA, December 31, 2026, without the place). The upload went from 13.1 to 12.2 MB and the start on a developer's machine from 252 to about 214 ms, but the late answers were as late as before: 543 and 562 ms (median), 60 rounds each. It is kept because it costs nothing and stops the start from growing, not as a gain a visitor sees. Cloudflare's "Worker Startup Time" cannot show such a change: it was 224 to 393 ms over eleven deploys of nearly the same size.

Not worth trying: minifying the API's code. The Errors page groups errors by function names, and code and API operation names rely on class names, so both would suffer; the start would gain about 10 ms.

## Looked at and left: a small Worker for Home's reads

Only the five reads that Home makes for guests, as a Worker of their own that starts faster (December 31, 2026; built and started on a developer's machine only, code compressed, median of 7 starts):

| | Size | Start |
|---|---|---|
| The whole API | 2.2 MB | 206 to 210 ms |
| The five reads with the API's general checks | 0.82 MB | 71 to 72 ms |
| The same, with three small helpers of the live list (`forManager`, `recordingHidden`, `isPremiere`) in a light file | 0.36 MB | 41 to 43 ms |

Not built, because a rule would then exist twice, even with shared code:

- **In time.** Two Workers are released one after the other, so a new visibility rule holds in one before the other.
- **In settings.** It needs its own list of databases, buckets, keys and switches for each environment.
- **In memory.** What the API drops at once after a change has to be dropped there too. Cloudflare does not document whether a Worker called through a service binding shares that cache; without it, Home could show a change up to 30 seconds later than today.

The gain is also unsure: it would serve only guests on Home, so it would be idle, and start, more often than the API.

## The guard

`apps/api-videos/test/round-trips.spec.ts` asks the real Worker for each page's API path and counts the waits, in a fresh isolate and in one that has answered before. There is no clock in it. Its number goes up when a read starts to wait for another; the failure lists every wait with its reads. `SHOW_TRIPS=1` prints the lists of passing paths too:

```sh
cd apps/api-videos
SHOW_TRIPS=1 npx tsx --conditions=import --test test/round-trips.spec.ts
```

`test/library-fixture.ts` fills the database and buckets through the real index writers. With `{ videos: 20000, channels: 500 }` it also serves to look at query plans (`SqliteD1.trace` and `plan()`).

## Signing keys

The keys that sign Bunny URLs are kept in the isolate for at most five minutes, each by its own binding, and never when the read failed or was empty (`signingLibraries`, `getCachedSecret`). They only sign outgoing URLs, which Bunny checks; nothing here checks an incoming token with them. After a key is changed, URLs can carry the old key for up to five minutes: keep the old key valid at Bunny until then. The API key of a library is not kept.
