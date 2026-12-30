# Media providers

Owner, 2026-11-14: "providers are providers, on or off, a video has a provider, but apis need to be
ours, inside settings and current video provider control where things are saved or pulled from, a
video can have multiple providers, future we might add more, admin should allow input into one or
more, playback should be one or more with loadbalancing, fallback or other rules".

Today's providers are **Bunny Stream** and **R2** (our Cloudflare stack: R2 + the transcoder
Container + the media Worker, see [R2-DELIVERY-PLAN.md](./R2-DELIVERY-PLAN.md)).

## The model

```
        clients (web, embeds, apps)  ── only ever talk to our API ──┐
                                                                    ▼
  api-videos ── settings (global_settings/ops/media-delivery.json, version 2)
             ── per video: provider records (which providers hold it, their ids, status)
             ── registry (lib/media/providers) ── bunny adapter ── Bunny Stream
                                                └─ r2 adapter    ── R2 / media Worker
```

- **A provider** is an adapter in `apps/api-videos/src/lib/media/providers/` implementing
  `MediaProvider` (`types.ts`): `record` (this video's copy, or none), `playback` (signed playlist and
  frame of a ready copy), `isOwnAutoThumbnail` (is a stored thumbnail this provider's automatic frame
  of the video), `probe` (can viewers reach it) and `ingest` (`upload-proxy`: bytes stream to it
  through our TUS proxy; `from-original`: it builds its copy from our kept original).
- **Adding a provider** = a new adapter file, its id in `MEDIA_PROVIDER_IDS`
  (`packages/shared-types/src/media-providers.ts`) and its label. Call sites never name a provider;
  they ask the registry (`provider(id)`, `allProviders()`, `videoProviderRecords(video)`).
- **A video's providers.** New videos carry `media.providers` (`{ [provider]: { ref, status,
  libraryId?, addedAt, readyAt?, error? } }`). Rows written before
  providers existed have no `media` field and are read in code, never backfilled: Bunny under the
  video's own id (the GUID was the id) with the row's `uploadStatus`, plus R2 where `video.r2` exists.
  `bunnyRef(video)` is the one way to get a video's Bunny id.

## Settings

One document per environment at `global_settings/ops/media-delivery.json` (the key the old delivery
switch used), cached 30 s per isolate (`lib/media/settings.ts`):

| Field | Meaning |
|---|---|
| `providers.<id>.enabled` | on or off. Off: never offered for playback, never an ingest target, not probed |
| `ingest` | providers new uploads go to (one or more) |
| `playback.strategy` | `priority` (try `order` in turn) or `weighted` (pick the first by `weights`, the rest follow in `order`) |
| `playback.order` / `weights` | the provider order; weights are relative shares (0-100) |
| `playback.assign` | `video`: a video's bucket is stable (FNV of its id); `view`: drawn per request |
| `health` | `enabled`, `failureThreshold` distinct fallback reporters in `windowMinutes`, `probeFailures` in a row, `cooldownMinutes` |
| `thumbnails.store` | where new custom thumbnails are stored |
| `channels.<channelId>` | override: `ingest`, `strategy`, `order`, `weights`, `note` (at most 200 channels) |

A video's override (`mediaOverride` on the record: `strategy`, `order`, `weights`, `note`; no
`ingest`) wins over its channel's, which wins over the global settings (`effectiveRules`). It sits
beside `media`, not inside it: `media` present means "new-style record" to every adapter, so pinning
a legacy video must not add it (`lib/media/video-override.ts`). Refused with 400 `problem` when its
order reaches no provider that is on and holds a copy that has not failed (`not_playable`), or
weighted with all of those at weight 0 (`weights_zero`).

**Refused** (`settingsProblems`, checked by admin-api and again by api-videos; 400 with `problems`):
no provider on, empty ingest, an ingest target that is off, no enabled provider in the playback order,
ingest targets none of which can play, weighted with every playable weight 0, the thumbnail store off,
and channel overrides with the same faults. A provider that is off may stay in the order: it is
skipped while off and back in place when switched on.

**Day one = before.** A stored legacy switch (`{ mode, r2Percent, assign, transcode }`) is migrated
in memory (`settingsFromLegacy`): `bunny` → priority `[bunny]`; `r2` → priority `[r2, bunny]`;
`split` → weighted `[r2, bunny]` with `{ r2: p, bunny: 100 - p }`; `transcode: false` → ingest
`[bunny]`. The unit tests check every bucket of every mode against the old picker. Saving writes
version 2 plus the legacy fields derived from it (`legacyFromSettings`), so rolling api-videos back
plays and transcodes the same way. Defaults: both providers on, ingest `[bunny, r2]`, playback
priority `[bunny]`, assign `video`, thumbnails on Bunny.

Routes: api-videos `GET|PUT /internal/media/providers`, admin-api `GET|PUT /api/media/providers`
(`media:manage`, audited as `media:delivery` with the old and new document). The legacy
`/settings` pair still works and rebuilds playback from the old shape, keeping the rest. A video's
override: api-videos `PUT /internal/media/videos/:id/override`, admin-api
`PUT /api/media/videos/:id/override` (`{ override | null }`, audited as `media:video:<id>`).

**Admin.** The videos admin **Media pipeline › Providers** tab (`/media/providers`, beside Delivery in the Media pipeline tabs) edits all of it (`ProviderSettings.tsx`): providers
on/off with their health and "Check now", upload targets, strategy, order (also the fallback order)
and weights with each provider's share, the draw, the health fallback numbers, the custom thumbnail
store and channel overrides. The same `settingsProblems` run as the admin edits, so an unsafe
document cannot be submitted; switching a provider off, changing which provider plays first, or
dropping an upload target asks first in the in-app dialog. The **video page** (`VideoProvidersPanel`)
lists the video's copies and their state, the rules its plays use now and where they come from
(settings, channel, or pinned), and pins or unpins that one video. The admin video detail carries
this as `media` (`AdminVideoMedia`, no provider-side ids). "Encode again at Bunny" on a video Bunny
holds no copy of answers 409 `not_on_bunny`, shown as "use Transcode again for its R2 copy".

## Playback

`choosePlayback` (`lib/media/playback.ts`) → `planSources` (shared-types):

1. Rules: global → channel override → video override.
2. Candidates: providers whose copy is ready, that are on and not excluded by the player.
3. Order: `priority` keeps `order`; `weighted` picks the first by cumulative weight at the bucket,
   the rest follow in `order` (all weights 0 → `order`, reason `weighted_zero_weights`).
4. Health (when on): unhealthy providers move behind the healthy ones, never dropped
   (`unhealthy_moved`).
5. Each provider's adapter signs its URLs; one that cannot is skipped (`failed`).

The response carries `sources` (ordered), `playUrl` (= the first) and `delivery.source`. The
thumbnail becomes the playing provider's frame only when the stored one is a provider's automatic
frame of this video. Custom and legacy images, and their size variants, stay. Embeds
(`lib/media/public-play.ts`) sign at a pinned hour so their URLs stay cacheable. The decision log
and the fallback endpoint are described in the [RUNBOOK](./RUNBOOK.md#which-source-a-play-got).

**The web player** (`apps/web/src/components/VideoPagePlayer/useDeliveryPlayback.ts`, every watch
page and embed) plays `sources[0]`. On a fatal error, or a stall of 15 s, it moves to the next source
at once, from the same position, and reports the failure with
`GET /api/videos/:id/playback?exclude=<every provider that failed so far>&reason=<class>`, which feeds
provider health. Only when the list is used up does it wait for that answer and play the sources it
names (never one that already failed). A response with only `playUrl` (older API) is a one-source
list labelled by `delivery.source`. One QoE session per load records the provider the API asked
for, the one it ended on and the first reason. E2E: `apps/web/e2e/release/provider-fallback.player.spec.ts`
(local stack, `POST /__fake/media/down`).

**Playback failure records** (owner 2026-12-20: "always record the request and response"; "we need
to know which is which"). The web reports through `POST /api/videos/:id/playback` (`{ exclude,
reason, status?, capture? }`; the GET with `&status=` still works for native players). The player's
VHS response hook (`apps/web/src/lib/video/manifest-capture.ts`) keeps the last failed playlist
request: status and text, the response headers CORS lets it read, the first 2 KB of the body, timing,
the page origin (the Referer it sent) and user agent; a CORS/network failure is stored as "opaque"
with no status. The signed part of the URL becomes `[signed, expires <time>, valid at request:
yes|no]` in the browser and again in api-videos (`redactSignedUrl`, shared-types
`playback-failure.ts`); no IPs, cookies, Authorization headers or signature values are kept. The web
Server Action forwards the browser's user agent (`X-AUN-Viewer-UA`) and Cloudflare's verified-bot
category (`X-AUN-Viewer-Bot`), so api-videos classes the report as a real viewer (signed-in callers
always), a bot or crawler, or unknown. The record goes through `PROCESSING_CHECK_QUEUE` (retry, DLQ)
into D1 `playback_failures` (newest 20 per video, 30 days). Only real viewers' failures raise the
Errors item `media-playback-failed:<videoId>`; bot-only failures are stored and listed but stay quiet.
The item shows "Real viewers: N (403 ×N) · Bots: M", the latest attempt's request and response, and
links to `/media/playback-failures/<videoId>` (every kept attempt). Media › Playback failures lists
every video with failures (bot-only ones marked Quiet). The client contract for every player (fields,
redaction, classification inputs) is [PLAYBACK-FAILURE-CONTRACT.md](./PLAYBACK-FAILURE-CONTRACT.md).

## Health

Two signals per provider (`lib/media/health.ts`):

- **Player fallbacks** away from it (`/playback?exclude=`), counted only when that provider was
  ready for the video, one row per provider, minute and reporter in D1 `media_provider_health`
  (pruned after a day). The reporter is the client's network (its IPv6 /64, or its IPv4 address)
  hashed with HMAC keyed by `MEDIA_SIGN_KEY` and the day, so a stored row cannot be turned back into
  an address. The window counts **distinct reporters**: one client looping over many videos counts
  once. Fallbacks alone can demote a provider, because players see failures a probe cannot (CORS,
  decoding, one region), and demoting only reorders the sources; it never removes a way to play.
- **Probes**, every minute from the api-videos cron: Bunny is a HEAD on the primary CDN host
  (anything below 500 is up); R2 is a HEAD of `pub/_health/probe.txt` through the public media
  domain (written through the binding only when the edge answers 404).

**Idle cost.** The cron fires every minute, but a quiet minute (every provider healthy, last probes
passed, no fallback rows in the window) returns before probing until `IDLE_CHECK_MINUTES` (15) have
passed since the last check, so an idle site costs one zero-row D1 read a minute and a probe pair
plus one snapshot write every 15 minutes. Any fallback row, failed probe or unhealthy provider
brings back the minute cadence. The snapshot is rewritten only when its state changed or the idle
interval is due, and stale rows are pruned on the first stored pass of each hour. **Check now** is
always forced (probes and writes). Fallback reports are counted (D1 writes) at most 6 a minute per
video and 6 a minute per client network (`WATCH_TIME_LIMITER`); the answer itself is never refused.

`nextProviderHealth` turns them into `healthy` / `unhealthy`: unhealthy after `probeFailures` failed
probes in a row or `failureThreshold` distinct fallback reporters in the window, healthy again after `cooldownMinutes`
with passing probes and fallback reporters under the threshold. The snapshot is stored at
`global_settings/ops/media-health.json`. Turning unhealthy raises the Errors page item
`media-provider-health:<id>` with **Check now** (`POST /internal/media/health/check`, registered in
admin-api `SERVICE_RETRIES`); recovering resolves it.

## IDs

Every new video gets **our own id** (`newVideoId`, a UUID: the same shape as the Bunny GUIDs older
videos use as their id, so every route, id check and URL pattern keeps working). A provider's id for
its copy is stored on the record, `media.providers.<p>.ref`: Bunny's GUID, or for R2 our own id.
Lookups from the provider's side (the reaper's orphan sweep, collection repair, the signing
middleware) go through D1 `media_provider_refs` (`provider, ref → video_id`), written when the
provider-side video is created (`recordProviderRef`).

Legacy rows have no `media` field and are never rewritten: their id **is** their Bunny GUID.
`bunnyRef(video)` is the one accessor (stored ref, else the id on a legacy row, else null: Bunny holds
no copy). Every Bunny call (TUS signing, status, collections, title sync, thumbnails, delete, the
processing loop, the reaper, privacy erase) asks it, and a video Bunny does not hold is never sent to
Bunny. Old URLs and ids keep working because nothing about a legacy row changes.

## Ingest

Every upload path (single and bulk initiate, multipart, API create) asks `planIngest`
(`lib/media/ingest.ts`):

```
planIngest(channel) ─► ingestTargets(settings, channel override)
                    ─► our id
                    ─► Bunny targeted: create the Bunny video, its GUID → media.providers.bunny.ref
                    ─► media.providers: one pending entry per target
```

- **Bunny targeted:** the bytes stream to Bunny through our TUS proxy as before (signed with the
  GUID). The proxy copies them into the originals bucket, and R2, when targeted, transcodes from that
  original once the upload completes.
  Bunny can answer 201 for an upload it then does not have: every HEAD and PATCH on it is 404 for good
  (7 of 48 creates measured on stage, 2026-12-14). So the proxy asks for the new upload once (HEAD)
  before it answers the client, creates it again for the same video when Bunny says 404/410 (3 creates
  in all), then answers 503 and the client retries. A check that fails or times out proves nothing: the
  upload goes ahead.
  The release E2E suite treats Bunny still losing the upload after those retries as a vendor fault,
  not ours (see [Vendor faults in the release gate](#vendor-faults-in-the-release-gate)).
- **Bunny loses the upload later** (404 or 410): it goes on in our own target, and a queued job sends Bunny the whole
  file afterwards ([SLOW-UPLOADS.md](SLOW-UPLOADS.md#bunny-loses-an-upload)).
- **Bunny not targeted:** our TUS proxy is the upload server (`lib/media/r2-tus.ts`). Each PATCH is
  written to the originals bucket in parts ([SLOW-UPLOADS.md](SLOW-UPLOADS.md)), at
  `src/<id>/<uploadKey>/<offset>`. The offset is the contiguous coverage of stored parts, so a resume
  continues where the bytes end. POST needs `Upload-Length` (at most 5 GiB, and equal to the
  size announced at initiate). PATCH needs `Content-Length` (411), refuses a wrong offset with 409 and
  the stored offset, and refuses anything once the upload finished (409). DELETE removes the parts of
  an unfinished upload only. Completion runs the same `markUploadComplete`: the original is completed
  with the upload's own key, then the transcode is queued. When the original cannot be completed and R2
  is the only copy, the video is flagged for re-upload (Errors page).
- **Readiness from R2:** when R2 decides the video's state (R2 holds a copy and Bunny none, or Bunny's
  failed), the transcode's `ready` event makes the video ready the way Bunny's sync does: `uploadStatus`
  ready, `playableAt`, size and duration from the job, R2's own frame as the thumbnail unless a custom one
  is set, published, then the same uploader notification and subscriber fan-out
  (`announceAndRecordProcessingResult`). A final transcode failure fails the video
  (`processingIssue: encode_failed`), and the Errors page item offers Retry. `media.providers.<p>.status`
  mirrors each provider (Bunny in the processing sync, R2 in the job events).
- **Readiness from Bunny, asked live:** the check loop (`lib/processing/loop.ts`) looks at Bunny every
  15 s to 5 min, so the stored status can say processing for minutes after Bunny's copy plays. Pages
  that wait on it ask Bunny themselves with the same shared sync (`syncVideoFromBunny`): the owner's
  `GET /api/videos/:id/upload-status`, and Studio's audio tracks (`GET` and `POST
  /api/videos/:id/audio-tracks`, `withBunnyState` in `lib/audio-tracks/service.ts`), only for a video
  not ready yet that Bunny holds a copy of. Studio's Audio tracks panel checks back every 8 s while the
  video processes. Release v2026.12.15.2 failed on this lag: Bunny finished between two loop checks and
  Studio still said "not ready" when the test's wait ran out.
- **Both targeted, Bunny fails:** the video does not fail while another copy is pending or ready
  (`planSync` with `otherCopy`). R2's copy is promoted when ready.

### R2 only on the Cloudflare stack

Turning Bunny off for ingest (globally or per channel) makes the Cloudflare stack the whole pipeline:
our Worker takes the upload into R2, the transcoder Container (FFmpeg, `apps/media`) builds the HLS
ladder and the frame, and the media Worker and R2 custom domain serve it. Why this holds:

- every piece is already in production for the dual write and proven end to end on stage by
  `media-delivery.spec.ts` (queue → Container → R2 → signed `/priv/` playback);
- the original is the master: retention never deletes the original of a video R2 alone holds
  (`media_originals.keep = 'sole_copy'`, migration 0036), so a re-transcode can always start over;
- no new vendor and no new secret; the transcoder's retries and DLQ, and the Errors page with Retry,
  already cover failures.

Day one does not change: the defaults keep Bunny as the ingest target and the first playback source,
and production is not switched to R2 only.

## Vendor faults in the release gate

Owner rule (2026-12-14): **do not block a release on vendor issues; our own bugs still block.** Bunny
Stream on the shared QA/stage library is a vendor. On 2026-12-14 two releases failed the stage gate
(`audio-tracks.player.spec.ts: no passing result in the encode job`) because Bunny started an encode
~21 minutes late (a 3 s clip sat at 0 %) while its status page said operational, and because it
accepts a TUS create (201) and then answers 404 for that upload for about 1 in 7 creates.

The release suite (`apps/web/e2e/release/`, rules in `vendor-rules.ts`) classifies each case:

| Case | Classified | Gate |
|---|---|---|
| A wait for Bunny times out while Bunny itself, asked live through `GET /api/videos/:id/upload-status` (`encodingStatus` present), still has every waited-for video uploading or processing | vendor: `vendor-degraded`, kind `encode-slow` | not blocking |
| Bunny keeps losing the upload after our retries: the proxy's 404/410 "Upload failed" or its 503 "Upload service lost the upload" (3 creates, #2543), seen twice by the page (the client re-creates once), or `createVideo`'s second try failing that way | vendor: `upload-lost` | not blocking |
| Both attempts of a provider-retried spec failed while only Bunny's hosts (or the proxy's 423 relaying Bunny) were slow or failing | vendor: `provider-slow` | not blocking |
| Bunny says ready (or failed) while we still wait: our sync, listing or processing loop | ours | fails |
| A timeout with no live Bunny answer (our records alone), or a video missing from the list | ours (`encode-timeout`) | fails |
| Our API errors, our proxy's other 5xx, a gateway error from our own hosts, R2 transcodes, wrong player behaviour after the encode, any assertion | ours | fails |

A vendor-degraded test carries a `vendor-degraded` annotation (provider, what, our video id, seconds
waited, Bunny's last status and %), is skipped, and `outcome-reporter.ts` lists it under
**Vendor degraded (not blocking)** in the job summary with a `::warning::`. A required media spec
(`media-delivery`, `audio-tracks`) counts as covered by a vendor-degraded skip; if every one of them
is vendor-degraded the run still passes with a loud warning that the media gate proved nothing. The
`vendor-report` job of `release-e2e.yml` (`scripts/ci/vendor-degraded-issue.ts`) opens or updates
one issue per target, "Bunny stage encode degraded" (label `vendor-degraded`), with the numbers, and
closes it after a full run without any. A part of the run that delivers no results (its
`release-outcomes*.json` is missing or empty, `scripts/ci/release-outcomes.ts`) makes that job red and
keeps the issue open; it does not block the release. `RELEASE_SKIP_STAGE_E2E` is not involved: it stays the
all-or-nothing override.

## Thumbnails

- **Automatic frames** come from the provider that holds the copy: Bunny's `thumbnail.jpg` under its
  GUID, or R2's `thumb.jpg` from the transcode. A stored frame of one provider becomes the playing
  provider's frame only when it is a provider's automatic frame of this video (Playback above).
- **Custom thumbnails** (uploaded, or a frame the uploader picked) are stored where
  `thumbnails.store` says (`lib/thumbnail/store.ts`): Bunny image storage (`images.alummahnow.net`)
  or the public media bucket under `pub/thumbs/<id>/` (purged with the video's media). Each upload gets
  its own path.
- **Never replaced automatically:** custom and legacy images stay as they are. Every path that sets a
  thumbnail refuses an image of another shape than the video (422 on upload; dropped at initiate), and
  the daily thumbnail check flags mismatches on the Errors page. For a video with no Bunny copy it flags
  and never swaps in a frame.
- **Signing per response:** stored URLs never carry a token. The response middleware signs Bunny
  URLs (a new video's GUID counts as its own only through `media_provider_refs`, so a record cannot sign
  another video's GUID) and private R2 frames (`lib/media/frame-signing.ts`). A private frame gets a
  **file token** (`mediaFileToken`) that the media Worker accepts for that one file, never for the
  playlist or segments. Folder tokens come only from the playback decision, after its visibility check.

## Our APIs only

Clients never see provider internals: video views drop `r2`, `media`, `bunnyLibraryId`,
`tusUpload`, `uploadFingerprint`, `lastInitiateAt`, `abandoned`, `processingAnnounced` and
`thumbnailCheck` (`publicVideoFields`), beside the processing and review internals they already
dropped. What leaves the API is our ids and server-signed playback and thumbnail URLs.

## Backfill

Existing Bunny-only videos get an R2 copy from the admin's R2 backfill page (copy, transcode, verify), which then
flips playback to R2 first through these same settings: a video override, a channel override or the global order.
See [BACKFILL.md](./BACKFILL.md).

## Code map

| What | Where |
|---|---|
| Types, settings model, migration, planner, health machine | `packages/shared-types/src/media-providers.ts` |
| Adapters and registry | `apps/api-videos/src/lib/media/providers/` |
| Settings store | `apps/api-videos/src/lib/media/settings.ts` |
| Playback decision, view rewrite, fallback counting | `apps/api-videos/src/lib/media/playback.ts` |
| Health | `apps/api-videos/src/lib/media/health.ts`, D1 `0036_media_providers.sql` |
| Originals kept for a sole R2 copy | `apps/api-videos/src/lib/media/originals.ts`, D1 `0038_media_originals_keep.sql` |
| Internal routes | `apps/api-videos/src/endpoints/media/mediaInternal.ts` |
| Admin routes | `apps/admin-api/src/routers/media.router.ts` |
| Per-video override | `apps/api-videos/src/lib/media/video-override.ts` |
| Admin UI | `apps/admin-web/src/app/(protected)/media-providers/` (the Video providers page, `ProviderSettings.tsx`), `videos/[id]/VideoProvidersPanel.tsx`, `src/components/media/ProviderOrderEditor.tsx`, `src/lib/media/providers-form.ts` |
| Our ids, refs, ingest plan | `apps/api-videos/src/lib/media/refs.ts`, `ingest.ts`, D1 `media_provider_refs` |
| Our own TUS target | `apps/api-videos/src/lib/media/r2-tus.ts`, `endpoints/video/tus/tusProxy.ts` |
| Readiness from R2 | `apps/api-videos/src/lib/media/r2-delivery.ts` (`readyFromR2`, `applyJobEvent`) |
| Custom thumbnail store, frame signing | `apps/api-videos/src/lib/thumbnail/store.ts`, `lib/media/frame-signing.ts`, `apps/media/src/edge.ts` |
| Local stack fake media pipeline | `scripts/local-stack/fake-external.ts` (`POST /__fake/media/transcode/<id>`, `media.local-stack.test`) |
| Tests | `apps/api-videos/test/media-providers-*.spec.ts`, `media-playback.spec.ts`, `media-video-override.spec.ts`, `apps/admin-api/test/media.test.ts`, `apps/admin-web/test/media-providers-form.test.ts`, `apps/media/test/edge.test.ts`, E2E `apps/web/e2e/release/r2-only-upload.player.spec.ts` and `apps/admin-web/e2e/22-media-providers.spec.ts` (local) |
