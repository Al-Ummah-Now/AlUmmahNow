# Uploads over very slow or broken internet

What the upload server keeps when a line is slow or breaks. Code: `apps/api-videos/src/lib/media/store-arriving.ts`
(both targets), `r2-tus.ts` (our own target), `bunny-tus-store.ts` (Bunny), `TusUploadGate` in
`endpoints/video/tus/tusProxy.ts`. Tests: `apps/api-videos/test/slow-uploads.spec.ts` over `scripts/slow-line`.

## Rules

- **A PATCH is stored while it arrives,** in parts of its own. A part ends after 8 MB or 25 seconds, whichever comes
  first. When the body breaks, what is held is stored too. So the size of the client's chunk no longer matters for
  what a break costs, and apps already installed get this without an update.
- **HEAD answers the bytes stored without a gap.** A client asks HEAD after every break and goes on from there; its own
  count can be behind or ahead. A PATCH at any other offset is 409 with `Upload-Offset`.
- **HEAD ends a dead chunk.** A phone that lost its signal tells nobody, so its last PATCH can stay open here. A HEAD (or
  DELETE) of the same upload ends that PATCH, waits up to 10 seconds until its bytes are stored, and then answers. A
  second PATCH does not: it gets 423.
- **Parts are stored one after another.** Nothing is stored behind a gap, and a stored part is never written over.
- **A failed write is tried again** (3 times) while the bytes are held, before the client hears of it.
- **A slow chunk is checked again** every minute: the video is still there and the person may still upload to it.
- **A fast line pays nothing for this.** When a part will be full within 15 seconds, its write starts at once and the bytes
  run through it.
- **Memory.** An upload holds at most two parts. When more than 6 uploads share an isolate, parts get smaller (1 MB at least).

## Bunny

Each part is a PATCH of its own at Bunny, so Bunny's offset moves while a slow chunk is still coming. After a break we ask
Bunny how much of the open PATCH it kept and send the rest from memory. Not possible: Bunny reports its offset only after a
PATCH has ended and takes one PATCH at a time. So if our own process ends in the middle of a part, that part (at most 25
seconds or 8 MB) is sent again by the app.

## Limits on the way (checked 2026-12-28)

| Where | Limit | Can it end a slow chunk that moves? |
|---|---|---|
| Cloudflare, client side | an idle connection closes after 400 s | no, bytes are coming |
| Cloudflare, request body | 100 MB per request | no; chunks are at most 64 MiB |
| Cloudflare, body inspection | "standard" looks at the start of the body and passes the rest on as it comes | no |
| Worker | no limit on time while the client is connected; CPU 30 s, waiting does not count | no |
| Worker runtime update | open requests get up to 20 minutes, then end | yes, rarely: a break like any other, what came is stored |
| Durable Object | no limit on time while the caller is connected; a new version of ours restarts it | yes, at a deploy: at most one part is sent again |
| Durable Object, body sent out | 100 MiB | no; parts to Bunny are at most 8 MB |
| Our upload gate | ends a PATCH after 2 minutes without one byte | no |
| Our rate limits | none on TUS PATCH and HEAD | no |
| Sign-in token | read when a request starts | no; the next request needs a valid one |
| Bunny signature | 1 hour | no; each part is signed on its own |
| Media Worker | R2 reads per request, 10,000 by default | was possible with very many parts; now 100,000 |

Sources: Cloudflare's [connection limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and
[body buffering](https://developers.cloudflare.com/changelog/post/2026-01-27-body-buffering-settings/).

## Cost

R2 takes $4.50 for a million writes. 100 GB over fast lines is 12,500 parts, about 6 cents. A slow line costs by time, not by
size: at most about 150 parts an hour for each upload, 0.07 cents, and more only by one part for each break. The upload gate
also runs for as long as the upload does (as before): about 0.6 cents an hour above the monthly allowance.

## Measured

In workerd on one computer, `scripts/slow-line` at 20 times the speed (`--scale 20`; the good line at its own speed). The old
server got 60 seconds for each.

| Line | File | Client's chunk | Old server: time, sent | New server: time, sent | Parts |
|---|---|---|---|---|---|
| Very slow | 2 MiB | 64 MiB | 13.4 s, 1.00 | 13.6 s, 1.00 | 1 |
| Slow and broken | 6 MiB | 64 MiB | never, 2.8 | 22 s, 1.01 | 7 |
| Slow and broken | 6 MiB | 5 MiB | never, 2.8 | 22 s, 1.01 | 8 |
| Slow and broken, silent cuts | 4 MiB | 64 MiB | never, busy after the first cut | 23 s, 1.00 | 6 |
| Comes and goes | 16 MiB | 64 MiB | never, 2.9 | 20 s, 1.00 | 3 |
| Slow and broken, to Bunny | 6 MiB | 5 MiB | 21 s, no copy of our own | 23 s, 1.00 | 9 |
| Good | 40 MiB | 64 MiB | 6.9 s, 1.00 | 6.9 s, 1.00 | 6 (was 1) |

"Sent" is bytes over the line divided by the file. The fake Bunny here keeps what came of a broken PATCH, which the old
server relied on.

A line of 1 Gbit/s, 96 MiB, median of 5 runs, taken in turn: our target 2.02 s before and 2.06 s after (64 MiB chunks),
2.53 and 2.62 s (5 MiB); Bunny 3.24 and 2.86 s (5 MiB), 1.84 and 1.96 s (50 MiB).
