# Keeping our own originals (R2 independent of Bunny)

Epic #687. Decided by the owner on 2026-11-12, after the first production R2 job had to wait for
Bunny's encode.

## Problem

Today an upload's bytes pass through our TUS proxy (api-videos) straight to Bunny, and we keep no
copy. The R2 transcode therefore reads back from Bunny, which has three costs:

- **Bunny's CDN refuses `/<id>/original`**, with 403 even when correctly signed, on QA (pull zone
  4943033) and production (library 400189). The R2 job can only use Bunny's MP4 fallback.
- **The MP4 exists only after Bunny encodes.** The owner's 63 s production upload waited about 9
  minutes for Bunny before R2 could start (2026-11-12).
- **Quality is capped at what Bunny produced:** a second-generation encode, at most 1080p.

The comparison is neither fair nor independent.

## Design

The original upload is kept in a private bucket we own, written by our own upload path, and the
transcode starts from it as soon as the upload completes, in parallel with Bunny.

**Bucket:** `al-ummah-now-media-originals[-qa|-stage]`. It is private, with no custom domain and no
public access.
- api-videos binds it as `MEDIA_ORIGINALS` (write, delete).
- apps/media binds it as `MEDIA_ORIGINALS` (read).

**Keys:**
```
src/<videoId>/<uploadId>/<offset, at least 15 digits>   parts of a TUS upload (or the whole file)
src/<videoId>/manifest.json                      { uploadId, size, parts, completedAt }, written at completion
```
`uploadId` is the TUS proxy upload id, so a re-upload of the same video (a new session) never mixes
with older parts.

### Writing: every path that receives the bytes

| Path | How the original is kept |
|---|---|
| `POST /api/videos/upload/initiate` and `/upload/batch/initiate` → TUS proxy `PATCH /api/videos/tus/<id>` (web, Studio, native apps) | The PATCH body is stored in parts of at most 8 MB ([SLOW-UPLOADS.md](SLOW-UPLOADS.md)): each part goes to Bunny as a PATCH of its own and is `put` to `src/<videoId>/<uploadId>/<offset>`. Both are awaited; **Bunny's answer is the response**, and an R2 failure is logged, never returned. |
| TUS for an R2-only video, including staff bulk imports | Each PATCH is stored in parts of at most 8 MB, each a new object at its offset. HEAD reconstructs the offset from contiguous stored parts so a restarted client can resume. |
| `POST /api/videos/upload` (multipart, the whole file in the Worker) | One part at offset 0. |
| `POST /api/videos` (VideoCreate) | Creates a record without bytes; the bytes then arrive through one of the paths above. |
| Live streams | Out of scope: live has its own R2 path. |

**Rules for PATCH parts:**
- **Keyed by offset, so retries are safe.** On our own target a part that is there is never written over, except when small parts are joined.
  A copy of a Bunny upload is: Bunny's offset decides there, and the bytes are the same.
- **Overlaps.** When Bunny kept fewer bytes than were sent, the client resumes from Bunny's offset, so
  parts may overlap. Assembly reads parts in offset order and skips bytes it already has.
- **Interrupted PATCHes.** A PATCH that breaks on its way never reaches us (Cloudflare hands it over whole). A copy whose R2 put failed three times is missing:
  assembly then sees a gap and the job falls back to Bunny's MP4. Nothing breaks; we lose only the
  independence for that one upload.
- **Small parts are joined** (`joinSmallParts`): parts under 1 MiB next to each other become one of about 8 MB, written over the
  first of them before the others are removed, so the upload is complete at every moment.
- **Memory.** An upload holds at most two parts (8 MB each, less when many uploads share the isolate).

### Completing

`markUploadComplete` already runs once Bunny holds every byte. Before it queues the transcode, it
lists the upload's parts and checks they cover `[0, size)`:
- **If they do:** it writes `manifest.json` and records the original in D1 (`media_originals`).
- **If not:** the job uses Bunny's MP4 fallback, as #955 does.

The transcode is queued at the same moment as today, now with a source that already exists.

The video also gets `uploadedBytes`, the size that arrived. No provider's numbers change it or `fileSize`. Until 2026-12-31 Bunny's
`storageSize` (every encoded version) replaced `fileSize` once a video was ready, so on older finished videos `fileSize` is not the
size of the file. The list of a channel's videos for the import app (`lib/admin/channelVideos.ts`) therefore takes the size from
`uploadedBytes`, the `media_originals` row (which stays when the original is deleted) or the upload's fingerprint, and leaves it out
when none of them has it.

### Reading (apps/media)

The source handler (`http://source.internal/src`) prefers the original. With a manifest present it
serves the container's Range requests by **virtual concatenation**: it finds the parts that overlap
the range and streams their byte ranges in order (R2 ranged gets). Nothing is copied or re-assembled
into one object.
- R2 multipart is not used: it needs equal-sized parts, which overlapping TUS chunks can't
  guarantee.
- The response carries `x-media-source: original`, recorded as `result.source.file`.
- For kept originals of 5 GiB or more, the container streams the original through its SHA-256
  check and lets FFmpeg seek through a loopback HTTP source. Each Worker read covers at most
  64 MiB and identifies the same upload manifest. The source takes no container scratch disk.
- **No manifest** (videos uploaded before this ships, or a gap): Bunny candidates as today. Bunny's
  `/original` stays first in case Bunny ever serves it, then its MP4s highest first.

### Large bulk imports

The proxy has no bulk file-size cap. Initiate (and resume) recommends 5 MiB chunks when Bunny takes
the bytes and 64 MiB (`R2_TUS_CHUNK_BYTES`, `lib/media/r2-tus.ts`) when our own target does; Studio
(Core, Apple, Desktop import), Tools and `aun` follow it, and the web upload picks 16–50 MiB itself.
R2-only PATCHes accept up to 100 MB per request, within Cloudflare's Free and Pro domain request limit.

The upload's gate remembers where its stored bytes end, so a PATCH asks the bucket nothing. It lists the parts (Class A)
only after a TUS HEAD (a resume), at a skipped or repeated offset, and once in a new gate (a deploy). A part
already at the offset (a repeated PATCH) answers 409 with where the stored bytes end.
Workers have 128 MB of memory per isolate. The R2 single-object and native multipart limits apply
to objects, while a TUS original is represented as many objects plus a manifest.

Bunny receives the original when the channel targets it. Its published Stream instructions
describe resumable TUS for large files without specifying a maximum video size. R2 transcodes in
the configured `standard-4` container have 20 GB of disk and four hours per attempt. Renditions
and review intermediates still use disk. Desktop encoding for R2 stages the rendition ladder
before the original finishes and checks the actual rendition size after packaging. The server
verifies those renditions against the original before publishing them. If a job exceeds its
working space, shorten the clips or use a smaller source. Delivery troubleshooting records the
failure and offers Retry.

### Retention and cost

- **Keep rule:** keep an original at least the retention days (default 30) after upload, and
  until the video's R2 rendition is `ready`, whichever is later. It is deleted when both hold.
- **Maximum:** the maximum days (default 90) is a hard limit for originals whose transcode never
  succeeds.
- **Configurable:** both are an admin setting (videos admin → Video providers → Cloudflare R2 settings →
  Keep upload originals), 7–90 days each, maximum ≥ retention. Super admins change it (audited as
  `media:originals-retention`); it is stored at `global_settings/ops/media-originals-retention.json`
  (shared-types `originals-retention.ts`). Unset = 30 / 90. The sweep reads it fresh each run, strictly:
  if it can't be read the sweep stops (reported on the admin Errors page) rather than falling back to
  the defaults, and a failed read is never cached.
- **Who deletes:** the daily cron starts the admin job `media.sweep-originals` (Operations → Jobs; one
  at a time). It works in pages of 200 on the partial index `idx_media_originals_sweep`, deletes due
  originals (`src/<videoId>/`) and marks the D1 rows, retrying through the jobs queue. The
  30-day purge, promote-to-permanent and erase also delete them, along with the renditions.
- **Kept longer:** the original of a video that Bunny gets again (`bunnyCopy` on the record,
  [SLOW-UPLOADS.md](SLOW-UPLOADS.md)) stays until Bunny confirmed the file.
- **Leftovers:** a bucket lifecycle rule deletes anything under `src/` older than 120 days (the
  default maximum + 30), for parts of uploads that never completed. It is why the setting stops at 90
  days: raise the rule first before allowing more.
- **Cost:** the daily cost job adds `originals_stored_gb` and the matching storage cost to the R2
  side. An upload to our own target is one Class A PUT per part of at most 8 MB plus a listing or
  two (above): a 330 MB source on a fast line is about 45. Slow lines: [SLOW-UPLOADS.md](SLOW-UPLOADS.md).

D1: `media_originals (video_id PK, upload_id, bytes, parts, completed_at, deleted_at)`, migration
`search/0023`.

`edge_hash` (migration `search/0196`) is the SHA-256 of the original's first and last MiB, or of all of a file up to 2 MiB.
The import app compares it with files of a folder, to tell which of them a channel has. It is empty until asked for: the
admin job `import.edge-hashes` (`apps/api-videos/src/lib/admin/channelVideos.ts`) then reads those bytes with ranged reads,
once per original, 10 videos a step. A new file of the video empties it. It is a hint for that comparison only: no upload is
refused or replaced by it.

### What does not change

- **Bunny:** the upload to Bunny is byte-for-byte the same request, and its response decides the
  client's.
- **Upload limits, sessions, resume and the reaper:** unchanged.
- **Delivery switch and playback:** unchanged.

## Rollout

1. This note.
2. **One PR** with the bucket (`ensure-resources`, configs for QA, stage and production), the tee in
   the TUS proxy and multipart upload, completion, the source handler, retention, the cost metric and
   tests. Merged on green code checks.
3. **QA check:** one upload. The R2 job must start within seconds of the upload completing and read
   `source.file = original`, at the source's full resolution, before Bunny is ready.
4. Production with the next videos release, after reporting to the owner.
