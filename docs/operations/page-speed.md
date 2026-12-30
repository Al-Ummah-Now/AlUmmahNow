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

## The guard

`apps/api-videos/test/round-trips.spec.ts` asks the real Worker for each page's API path and counts the waits, in a fresh isolate and in one that has answered before. There is no clock in it. Its number goes up when a read starts to wait for another; the failure lists every wait with its reads. `SHOW_TRIPS=1` prints the lists of passing paths too:

```sh
cd apps/api-videos
SHOW_TRIPS=1 npx tsx --conditions=import --test test/round-trips.spec.ts
```

`test/library-fixture.ts` fills the database and buckets through the real index writers. With `{ videos: 20000, channels: 500 }` it also serves to look at query plans (`SqliteD1.trace` and `plan()`).

## Signing keys

The keys that sign Bunny URLs are kept in the isolate for at most five minutes, each by its own binding, and never when the read failed or was empty (`signingLibraries`, `getCachedSecret`). They only sign outgoing URLs, which Bunny checks; nothing here checks an incoming token with them. After a key is changed, URLs can carry the old key for up to five minutes: keep the old key valid at Bunny until then. The API key of a library is not kept.
