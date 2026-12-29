# Uploads over very slow or broken internet

**When a line breaks, the piece on its way is lost, and only that piece.** So the client sizes its pieces to the line, and
the server says exactly where to go on. Code: `apps/api-videos/src/lib/media/store-arriving.ts` (both targets), `r2-tus.ts`
(our own target), `bunny-tus-store.ts` (Bunny), `TusUploadGate` in `endpoints/video/tus/tusProxy.ts`. Tests:
`apps/api-videos/test/slow-uploads.spec.ts` over `scripts/slow-line`.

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
| Slow and broken, pieces of 5 MiB | 6 MiB | never: 0 bytes kept | | 6 | 0 |
| Good, pieces of 64 MiB | 40 MiB | 7.4 s | 1.00 | 0 | 6 |

On QA, 1.5 MB at 300 kbit/s with a cut every 10 s: pieces of 1 MB never (0 bytes after 10 breaks), 256 KB in 66 s and 1.09
times the file, 64 KB in 85 s and 1.14 times.

A line of 1 Gbit/s, 64 MiB, median of 3: our target 1.98 s (64 MiB pieces) and 2.16 s (5 MiB), Bunny 2.21 s (5 MiB).
