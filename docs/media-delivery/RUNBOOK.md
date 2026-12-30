# Media delivery runbook (R2 + Cloudflare CDN beside Bunny)

Plan and design: [R2-DELIVERY-PLAN.md](./R2-DELIVERY-PLAN.md). Epic #687.

## What exists per environment

| | QA | Stage | Production |
|---|---|---|---|
| Public bucket (R2 custom domain) | `al-ummah-now-media-qa` → `media.qa.alummahnow.net` | `al-ummah-now-media-stage` → `media.stage.alummahnow.net` | `al-ummah-now-media` → `media.alummahnow.net` |
| Private bucket (no public access) | `al-ummah-now-media-private-qa` | `al-ummah-now-media-private-stage` | `al-ummah-now-media-private` |
| Worker (queue consumer, container, `/priv/*` route) | `al-ummah-now-media-qa` | `al-ummah-now-media-stage` | `al-ummah-now-media` |
| Transcode queue / DLQ | `al-ummah-now-transcode-qa` / `-dlq-qa` | `…-stage` | `al-ummah-now-transcode` / `-dlq` |
| Path-token key (Secrets Store) | `media-sign-key-qa` | `media-sign-key-stage` | `media-sign-key` |

The buckets and queues are created by `scripts/release/ensure-resources.ts` on every deploy. The
signing keys were created once, with `wrangler secrets-store secret create`.

## Releases

- **QA:** `deploy.yml` deploys `apps/media` from `wrangler.qa.jsonc` on every push to main (job `deploy-qa-media`).
- **Stage and production:** `release.yml` deploys `apps/media` from `wrangler.jsonc` (`--env stage` for stage) after the other apps' promote and its smoke. Containers take no versions upload, so this is a plain `wrangler deploy`. `scripts/release/transcoder-image.ts` runs first, on QA too: it names the transcoder image by a hash of `apps/media/container` (Dockerfile and modules), builds and pushes it only when the registry has no such image, and writes `wrangler.deploy.json` with that image's digest. A release that did not change those files (or the container's settings) therefore replaces no container, and running transcodes go on.
- **Media smoke:** `scripts/release/media-smoke.ts` checks three things:
  - `/priv/` with a bad token gets 403 from the Worker;
  - a missing `/pub/` key gets 404 from R2;
  - the transcoder application exists.
- **On a failed smoke:** the release runs `wrangler rollback` on the media Worker.
- **Cache Rule and Smart Tiered Cache:** applied by the release when the `MEDIA_CDN_API_TOKEN` secret is set; otherwise it skips with a notice.
- **Manual rollback:** `cd apps/media && pnpm wrangler rollback -c wrangler.jsonc [--env stage]`.
- **Viewers:** the production delivery switch defaults to Bunny. Uploads are dual-written to R2 from the first release. Viewers move only when an admin changes the switch on Media pipeline › Providers.

### 2026-11-30 transcode incident

In v2026.11.30.3 (#2159), `runJob` dropped the FFmpeg result. The container finished the encode and crashed while reading its timings, so the Worker retried and ultimately marked imports failed. Stage was green because both R2 specs skipped under the #929 timeout exception while the job still showed `transcoding`. The local stack runs a fake encoder, so it missed the crash too.

QA and stage now fail on R2 timeouts, failed attempts and retries as soon as the job reports them. The release reporter lists skipped tests and fails on any `encode-timeout` or skip of the R2 delivery or audio-track spec. The full encode job requires a passing result from both specs, or a `vendor-degraded` skip: since 2026-12-14 a wait that Bunny itself (asked live) had not finished, or an upload Bunny kept losing, does not block the release (owner: "dont block on vendor issues"; [PROVIDERS.md](PROVIDERS.md#vendor-faults-in-the-release-gate)). R2 is ours and never counts as vendor. PR CI runs the real container server with FFmpeg and checks for a `ready` event with timings and bytes for both downloaded and remotely read originals.

## Backfilling existing videos

Videos uploaded before R2 (only on Bunny) are moved by the admin on the videos admin's **R2 backfill** page, never by a
script: estimate from real sizes, a budget cap, Start; then "Play R2 first" and, separately, retiring a legacy Bunny
library after a grace period. See [BACKFILL.md](./BACKFILL.md). Failed videos are on the Errors page with Retry.

## Bunny originals

The transcode reads `/{id}/original` first. Bunny serves it only when the Stream library has:
- **Keep original files** (`KeepOriginalFiles`);
- **Expose originals on the CDN** (`ExposeOriginals`).

Both are set with the Bunny *account* API (`POST https://api.bunny.net/videolibrary/{id}`) or in the dashboard. The stored Stream library keys get 401 there (checked 2026-11-12). Until they're set, the transcode uses Bunny's MP4 fallback, which tops out at 720p and is a second-generation encode.

## Applying the CDN settings

```sh
# Plan (read-only): what differs, plus the purge and analytics access checks
CLOUDFLARE_API_TOKEN=… node --experimental-strip-types scripts/media-cdn/apply.ts --env qa
# Apply (and store the token for api-videos' runtime purge and analytics)
CLOUDFLARE_API_TOKEN=… node --experimental-strip-types scripts/media-cdn/apply.ts --env qa --apply --store-secret
```

Or run the **Media CDN settings** workflow (Actions → manual dispatch: env, apply).

- **What it manages:**
  - the custom domain and CORS on the public bucket;
  - one Cache Rule per env, found by its ref `al-ummah-media-cache-<env>` (it never edits other rules in the phase);
  - Smart Tiered Cache.
- **What it checks:** that the token can purge the media host's cache and read Account Analytics.
- **Token:** the repository's `CLOUDFLARE_API_TOKEN`, which has Zone Cache Settings, Cache Purge and DNS Edit, plus Account Analytics Read. `MEDIA_CDN_API_TOKEN`, if ever set, overrides it for zone calls.
- **Releases** apply stage and production. The manual workflow covers QA, or stage on demand.
- **By hand in the dashboard** (should a token ever lack zone access):
  - Caching → Cache Rules → Create rule:
    - Hostname equals `media.<env>.alummahnow.net` → Eligible for cache.
    - Edge TTL: use cache-control header if present.
    - Status code TTL: 400–599 → 10 s.
    - Browser TTL: respect origin.
  - Caching → Tiered Cache → Smart Tiered Caching Topology: on.

## Which source a play got

The API decides the order and returns every ready provider's signed playlist in it (providers:
[PROVIDERS.md](./PROVIDERS.md); `apps/api-videos/src/lib/media/playback.ts`):

- `GET /api/videos/:id`, playlist `videoItems` and the playlist queue: `sources` is the ordered list
  (`{ provider, src, type }`), `playUrl` is its first entry, and `thumbnailUrl` is that provider's frame
  only when the stored thumbnail is a provider's automatic frame of the video. Custom and legacy
  (imported) thumbnails are never replaced. `delivery` is `{ source }`, a label only.
- The order comes from the Delivery settings (strategy `priority` or `weighted`, the provider order and
  weights, assign `video` = the video's stable bucket or `view` = drawn per request), then the
  channel's override, then the video's. A provider that is off is never offered. With health-based
  fallback on, an unhealthy provider moves behind the healthy ones (never dropped).
- Players try `sources` in order. One that keeps a single URL calls
  `GET /api/videos/:id/playback?exclude=<provider>[,<provider>]&reason=<code>` and plays what it returns
  (`sources: []` when nothing is left). Reasons: `manifest_4xx`, `manifest_5xx`, `network`, `cors`,
  `decode`, `unsupported`, `stall_timeout`, `other`.

**Decision log** (Workers Logs, api-videos): `[Media] Playback decision` with
`{ videoId, strategy, order, ready, unhealthy, bucket, sources, chosen, reason, context }` (reason:
`priority`, `weighted`, `weighted_zero_weights`, `unhealthy_moved`, `none_ready`, `url_failed`). It is
`info`, so it shows on stage and QA; production runs at `warn` (docs/operations/logging.md), so raise
`LOG_LEVEL` there to see every decision. Fallbacks are `[Media] Playback fell back` at `warn` (always
kept) with `excluded` and reason `excluded:<code>`. Each one is counted per day in
`playback_fallback_daily` (`server_fallbacks` from the endpoint, `qoe_sessions` from the players' QoE
beacons) and per provider per minute in `media_provider_health` (the health signal). The Delivery
summary returns them as `fallbacks`, plus `providers` (the settings) and `health`.

**Provider health**: the every-minute cron probes each enabled provider and writes
`global_settings/ops/media-health.json`. A provider turning unhealthy is an Errors page item
(`media-provider-health:<provider>`, **Check now** = `POST /internal/media/health/check`), resolved when
it recovers. To see the state: `GET /api/media/providers` on admin-api.

## Checks

```sh
# Public object: second request is a HIT (needs the Cache Rule)
curl -sI https://media.qa.alummahnow.net/pub/<videoId>/<rev>/master.m3u8 | grep -i cf-cache-status
# Private path without a valid token: 403 from the Worker (never served by R2)
curl -s -o /dev/null -w '%{http_code}\n' https://media.qa.alummahnow.net/priv/1999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/x/y/master.m3u8
# A job as its container sees it (service binding from api-videos, or wrangler tail)
npx wrangler tail al-ummah-now-media-qa
```

**Release gate** (`apps/web/e2e/release/media-delivery.spec.ts`, #960, QA and stage): uploads one
short private clip as its own run account, waits for `r2.status = ready` on the owner's
`GET /api/videos/:id/upload-status`, then fetches the signed master playlist, a rendition playlist
and its segments from the media host. E2E run accounts are never transcoded, except the gate's
(`e2e+…-media-gate@e2e.alummahnow.net`): one clip per release run.

`cf-cache-status: DYNAMIC` on `/pub/…` means the Cache Rule is missing. Segments would then come
from R2 on every request, at Class B cost and with no edge cache.

## Failures

- **A job fails 3 times, or fatally** (`source_missing`, `no_video_stream`): the record gets
  `r2.status = failed`, and the Errors page shows a needs-action item with Retry. Viewers keep
  playing Bunny, which is untouched.
- **Audio-only upload** (`no_video_stream`, and the container saw an audio stream and no video
  stream): the file is refused, not flagged. The video fails with `processingIssue.code = audio_only`,
  the uploader's Studio says "This file contains audio only. Upload a file with a picture." and offers
  Upload again, and no Errors page item is raised (an older one for that video is closed). "Retry all
  failed R2 videos" skips it: the same bytes fail the same way. Audio is not packaged with a still image.
- **`source_missing`:** Bunny didn't keep the original. "Keep original files" must be on in the
  library's Encoding settings.
- **"Could not start job" (`reason` in the log line):** `capacity full` means all `max_instances`
  containers are busy (rare now that the dispatcher keeps starts under the admin's limit, see
  Capacity); `container start failed` means the container exited
  while starting, which is a broken image or the platform, never load. The consumer tries again
  after 15 s, 30 s, 60 s, 2 min, then every 5 min (`START_RETRY_DELAYS` in `apps/media/src/jobs.ts`),
  so a job resumes within seconds once the cause clears. After the queue's last delivery (9) the
  job is reported failed: the record gets `r2.status = failed` and the Errors page an item with
  "Transcode again", about 24 min after it was queued. 2026-11-15: an image without
  `container/review.mjs` crashed at every start (`ERR_MODULE_NOT_FOUND`, exit 1) from v2026.11.13.x
  to v2026.11.14.6; the release smoke now starts a real container (`GET /priv/_selftest`: the first call after a
  deploy runs it, a pass is reused for that Worker version, a failure reruns up to 10 times per version;
  any two real starts are at least a minute apart and at most 30 a day; the answer carries only the plain reason, the raw error is in the log) and the
  stage E2E fails a transcode that does not start within 2 min.
- **No container to give ("There is no container instance that can be provided…"):** the platform is
  busy, not the job. A first start waits as above. A job that already ran and is starting its next
  attempt waits the same steps, then every 5 min, about two hours in all (`CAPACITY_RETRY_LIMIT`), and
  keeps its attempt; then it fails and raises the Errors page item with "Transcode again". The other
  container jobs (MP4, captions, audio, reviews) use all 9 deliveries before they give up and are
  reported. A Studio export waits two hours, then fails and is raised with the admin.
- **Container logs:** the container's stdout and exits are Workers Observability events of type
  `cf-container` with `$container.applicationId` = the transcoder application's id (not the
  Worker's script name). `.github/workflows/media-diagnostics.yml` prints them, read-only.
- **Deploys and long encodes:** when the container really changes, Cloudflare sends SIGTERM to each
  running container and kills it 15 min later. (`rollout_active_grace_period` only leaves alone the ones
  that have run for *less* than that; it is no protection for a long encode.) So:
  - A source of 10 min or more in MP4, MOV, MKV or WebM is encoded in windows of 5 min
    (`apps/media/container/windows.mjs`), its sound beside them in one pass. A finished window is saved at
    once under `transcode-work/<videoId>/<jobId>/` in the private bucket; the windows are joined into the same
    files one pass writes.
  - On SIGTERM the container finishes and saves the window it is in, reports `container_restarted` and
    ends; the next attempt starts 15 s later, takes the saved windows and encodes the rest. A container
    killed without a word loses at most the window it was in. The original's hash is saved too, so once it
    was read through it is not again. Shorter or other sources, and every side job, run to their end in the 14 min
    the container allows itself.
  - An attempt that saved more than any before it uses up none of the job's 3 attempts, however often the
    job is interrupted. Without progress: a SIGTERM (exit 143), a lost launch or a restarted container
    retries after 15 s, up to 6 in a row; anything else counts as an attempt.
  - Saved work is used only for the same original, ladder, arguments and FFmpeg version.
  - Any fault of cutting, checking or joining goes on as one pass in the same attempt (`one pass` in the
    container's log says why). From there the attempt has its whole time again, counts as no progress, and
    later attempts do not try the windows. If FFmpeg itself fails on a window the attempt fails and is
    tried again; a job's last attempt is always one pass.
  - Nothing serves `transcode-work/` (the edge reads `pub/` and `priv/` only). It is deleted when the job
    is ready, fails for good, is cancelled or superseded; a 7-day lifecycle rule
    (`scripts/release/ensure-resources.ts`) removes what that missed.
- **Long videos on several containers** (`apps/media/src/split.ts` the table of windows, `split-run.ts` its
  Durable Object side, `container/split-encode.mjs` the containers' side): what sets the time of a long video is
  the encode, which keeps all four vCPU busy. So its windows are given to up to N containers, the job's own
  included. The job's own container (`main`) encodes too, joins every window in order and does the rest of the
  job; its helpers only encode.
  - **Switch and maximum:** Media pipeline › Providers › Cloudflare R2 settings, **Long videos** (`media:manage`;
    audited as `media:long-videos`; `global_settings/ops/media-long-videos.json`). On, at most 8 containers a
    video (2 to 32). Off, or a setting that cannot be read: one container, as before. A change is read
    within a minute: switched off, the helpers of running videos stop at once and their job goes on alone; a lower
    maximum holds for helpers started from then on.
  - **Short uploads first:** helpers take only places of the transcode range that nobody uses or waits for. When
    a job needs a place, the newest helper is stopped at once and its place given to the job. So the range's `max`
    is what limits the speed: at the default 4–4 a lone long video gets three helpers.
  - **Who has which window:** the job's Durable Object. A window is taken under a new id each time and told of
    every 5 s; three minutes of silence and it is given to another. What is saved under an id that is not the
    window's any more is not used. A helper is bound to the job and the attempt, and is answered 409 once those
    are over (ready, failed, cancelled, deleted, replaced).
  - **Faults:** a stopped or failed helper loses the window it was in; five failures and the video gets no more
    helpers. A window a helper cannot encode goes to `main`. If the table cannot be reached, `main` goes on alone
    from what is saved (`one container` in its log says why); a fault of the windows themselves goes on as one
    pass, as above. When `main` stops, its helpers go on and the next attempt takes what they saved.
  - **To see it:** the job on the troubleshooting page shows windows done of all, containers at work and the time
    left. The creator's progress is the same one number and never goes back.
  - **Cost:** the same windows are encoded once, so the vCPU time is that of one container, plus each helper's
    start and the 2 s before each window (3–4%). `containerSeconds` of the job counts its helpers.
- **Review media** (frames and speech) come from the video's own smallest rendition of at least 1280 pixels on
  its long side, not from a second decode of the original: a quarter less work for the whole job. If that cannot
  be read, the original is used. The original is read through (its hash and facts) while it is encoded, when
  the upload is pinned and no hash is expected; nothing is published before that has ended well
  (`source_read_failed` when it has not).
- **Long videos and the 20 GB disk** (`apps/media/container/disk.mjs`): a container of our type (`standard-4`)
  has 20 GB. (Cloudflare allows up to 40 GB and 8 vCPU with a custom type since 17 December 2026.) At the ladder's bitrate caps the output of 1080p is 3.9 GB an hour, and kept on the disk
  a job takes 4.5 GB an hour with its MP4. So the output stays on the disk only when it takes at most half of
  what is free (about 1.7 h of 1080p with a small original). Any longer video, or one that does not say its
  length, **rolls** (`"rolling":true` in the container's `packaging` log line):
  - Every rendition's `stream.mp4` is one multipart upload that is open while the video is encoded, 64 MiB a
    part, from memory: finished windows (or, in one pass, finished segments) are appended and deleted. The
    object exists only when it is complete; playlists, then the master, then the ready state come after it.
  - On the disk there is then at most: the original (when under 5 GiB; larger ones and large Studio exports
    are read in place), two windows and the sound while it encodes; the review media; and at the end the MP4
    alone, which is made from the uploaded 360p and sound (`rendition.internal`). Peak = max(original + 1.3 GB
    + 0.06 GB/h, 0.43 GB/h): 10.2 GB for 24 h. If the MP4 has no room (from about 35 h) the video is ready
    without it (`mp4 skipped`).
  - An upload is aborted by the container when it fails or is told to stop, and by the Durable Object when the
    attempt ends in any way. The next attempt starts new uploads and fills them from the saved windows.
  - Storage that refuses parts for 4 min ends the attempt, not the job; the next one goes on from the saved
    windows. It is not a reason for one pass.
  - Refused before the encode, with the sizes in the error: `source_too_large` (a source that has to be
    downloaded and has no room) and `disk_too_small` (not even two windows and the sound fit).
- **Capacity: concurrent transcodes** is an autoscaling **min–max range**, a setting of the R2
  provider: videos admin → **Media pipeline › Providers → Cloudflare R2 settings** (`/media/providers#r2-settings`;
  admins change it, audited as `media:transcode-limit` in `site_settings_log` with old and new range,
  Undo in the toast). Default 4–4 (a fixed 4, as before ranges). Rules: 1 ≤ min ≤ max ≤ the
  **Cloudflare limit** (shown as "Cloudflare limit: N" in the admin). We set no ceiling of our own:
  the container's `max_instances` is what Cloudflare allows. Containers have no per-application cap,
  only account-wide concurrency (15,000 vCPU, 60 TiB memory, 300 TB disk; Containers docs → Limits →
  [Account limits](https://developers.cloudflare.com/containers/platform-details/limits/#account-limits);
  `max_instances` has no documented maximum, Wrangler configuration → containers). vCPU binds first:
  every application reserves `max_instances` × its instance type's vCPU against the account's
  `total_vcpu` (15,000; `GET /accounts/{id}/containers/me` → `limits`), and Cloudflare refuses a deploy
  past it. The account is **shared with other projects**, so every application on it counts
  (`GET /accounts/{id}/containers/applications`) and 10% of the quota stays free so another project's
  deploy can't push ours over. Stage and QA keep 2 each (16 vCPU); on 2026-11-16 no other project had
  a container. Production: (15,000 × 0.9 − 16) / 4 = **3,371 instances**. v2026.11.15.3 tried 3,750
  and its media deploy was refused after the promote; the release now runs
  `scripts/release/container-quota.ts` in the Stage job, before anything deploys, and fails there
  (naming the largest production value that fits) if the planned media configs plus every other
  application on the account exceed the quota less 10%. Cloudflare
  raises account limits on request (account team or Support). The value reaches apps/media and
  api-videos as `MEDIA_TRANSCODE_CEILING`. The value lives in
  `global_settings/ops/media-transcode-limit.json` (written by api-videos; the first version's
  `{ limit }` reads as min = max), read by both Workers with a 30 s cache, so a change applies within a
  minute.
  - **Autoscaling** (`TranscodeSlots` Durable Object in apps/media, one object `global`;
    `src/slot-state.ts`, decision `scaleStep` in shared-types `transcode-limit.ts`): up to `min`
    transcodes run at once. A job that can't start waits: its message is sent again in 60 s and the
    delivery acked, so waiting never uses up one of its 9 deliveries; the oldest waiting job gets the
    next free slot. While jobs wait, one more slot opens each time a transcode starts or finishes,
    until nothing waits or `max` is reached. When a transcode finishes with nothing waiting, it falls
    back to `min`. Running transcodes are never stopped: over the allowance, new starts wait.
  - **Billing:** `min` is a concurrency floor, not warm instances. Cloudflare Containers bill an
    instance only while it runs (memory and disk per 10 ms while awake, CPU on active use only, nothing
    once it sleeps; developers.cloudflare.com/containers/pricing), and a transcoder starts only for a
    job, so idle slots cost nothing.
  - **Slots:** the Transcoder's watchdog renews its slot every minute (a job waiting for a retry keeps
    it until 10 min after its retry time) and gives it back when the job is ready, failed for good or
    cancelled; a slot nobody renews lapses after 10 min. If the slots object can't be reached the job
    starts anyway, under `max_instances`. Remux, caption-audio and live-review jobs are short and are not
    counted; they share the `max_instances` ceiling.
  - **Studio exports, 3 per channel** (`STUDIO_EXPORTS_PER_CHANNEL`): further ones wait in the channel's own line and
    start by themselves, oldest first, when one ends or its slot lapses. The creator sees "Queued". Waiting for
    its line, an export takes no slot, opens none and holds nobody else back. When a newer version of the same
    edit is exported, one that still waits gives way: `replaced.json` beside it names the newer one, and whoever
    asks for the old one gets the newer one. Which is newer is decided by when the edit was saved (`order` in the
    spec's metadata and in `newest-export.json`), not by which request came last. One that already runs goes on. Shorts keep their own limit.
    Media pipeline › Troubleshooting lists the exports that wait and why (`GET /internal/exports` on the media Worker).
  - While at least `min` transcode, a job waiting in `queued` is its turn coming, not stuck: the
    10-min sweep doesn't re-queue it and the troubleshooting panel doesn't flag `queued_too_long`.
  - Media pipeline › Overview's "Transcoder now" card shows "N running · M waiting · range min–max", the range
    and the ceiling, the jobs waiting and the oldest wait (from `media_jobs`, refreshed every 30 s), and
    links admins to the R2 settings. The R2 settings show the estimated cost of one more slot next to
    the fields: about $0.40 an hour while it transcodes (standard-4 list price, the same as
    `lib/media/costs.ts`), about $289 a month if busy all month, and the worst case with every slot up
    to `max` busy.
  - If Cloudflare raises the account limit, change `max_instances` and `MEDIA_TRANSCODE_CEILING` in
    `apps/media/wrangler*.jsonc` and `apps/api-videos/wrangler*.jsonc` together (a unit test checks
    they match) and release. The cost line shows the worst case at the admin's max so operators can keep
    container spend controlled: each busy slot is about $0.40 an hour.
- **One video:** its admin page has an R2 card with the status, the failure details when a
  transcode failed, and "Transcode again" (`media:manage`).
- **Dead letters** (`al-ummah-now-transcode-dlq-*`): only when api-videos could not be told that a
  job never started. The processor stores each one with the other dead letters, shows it on
  Operations → Jobs and opens an Errors page item (for a video, with Transcode again). The api-videos sweep re-queues videos stuck in `queued` for over an hour (or
  `transcoding` for six without word: no progress event in that time) and raises an Errors page item ("R2 transcode was stuck … re-queued
  automatically"). It counts its re-queues (`r2.sweeps`): stuck again after `MAX_SWEEP_REQUEUES` (2), the
  job is failed with reason `stalled` instead, like a job that gave up (the video fails too when R2 is its
  only copy; Errors page item with Transcode again). A dead job never shows "Queued" forever.
- **Long sources:** one transcode attempt may run for 1 h plus 4 times the probed source length, at
  least 4 h and at most 24 h (`attemptLimitMs`, `apps/media/src/jobs.ts`), so a 3.5 h 4K lecture gets
  15 h. Before the probe the 4 h floor applies. A stuck attempt is still stopped after 20 minutes without
  word from its container (`container_silent`), whatever its limit. Progress also touches the job's
  `media_jobs` row about once an hour, so the sweep above never takes a long attempt that reports for stuck.
- **Lost jobs:** an upload only R2 holds whose transcode was never queued (2026-12-01: the queue write hit
  an R2 error, and the video sat in Processing with no job). The processing sweep (`recoverLostTranscode`)
  queues it 15 min after the upload; still impossible after 2 hours, the video fails (`stalled`, "No
  transcode could be started"), its uploader is told, and the Errors item's Transcode again queues it from
  the stored original. A first job whose queue send fails is taken back, so this sweep sees it.
- **Bunny stalls:** when Bunny's checks stop without a result (stall limit, out of checks, or the loop died
  too often) and no other copy is coming, the video is `failed` with `processingIssue.kind = stalled`, not left
  `processing`. With an R2 copy still coming, only Bunny's copy is marked failed and R2 decides. Studio, the
  admin lists and the watch page all count a not-ready video with a processing flag as failed
  (`studioVideoStatus`), so Creators get Process again.
- **Container image:** `apps/media/container/Dockerfile` (node:22-alpine pinned by digest + ffmpeg),
  built only when its files change (see Releases). The tag is the hash of those files; QA, stage and
  production share the `al-ummah-now-media-transcoder` repository. Dependabot proposes base image
  updates monthly, which also bring Alpine's current FFmpeg. Old images count toward the 50 GB image
  storage. Prune with `wrangler containers images list` / `delete`, never a tag an environment still
  runs (each release prints it).
- **When a release does replace containers:** Cloudflare sends SIGTERM, then SIGKILL 15 minutes later.
  `rollout_active_grace_period` does not wait for a job: it only leaves alone, for now, an instance
  connected for less than that time.

## Troubleshooting panel (videos admin → Delivery)

Why a transcode waits or fails, without Cloudflare access (owner 2026-11-15: "why the logs are not on
admin to troubleshoot?"). Needs `media:manage`; the token needs a super admin.

- **Jobs:** every R2 job queued, starting, running or waiting to retry, and those failed or cancelled
  in the last 3 days (api-videos `GET /internal/media/troubleshoot`, from `media_jobs` and each video's
  transcoder Durable Object through the `MEDIA_WORKER` binding). Per job: video, state, attempt n of
  max, queued/started/next try, the last error in words (`transcodeErrorReason` in
  `packages/shared-types/src/media-troubleshoot.ts`; the raw, scrubbed error is one click away) and
  the container instance (named by the video id) with its state from the Containers API.
- **One reason everywhere.** `explainVideoFailure` (`packages/shared-types/src/video-failure.ts`) turns a
  failure into its reason, its cause (the file, our side, not known) and what to do. The Videos list, the
  video page, Processing, Delivery and Errors all show it (`FailureWhy`), with the file's name, and link to
  this panel (Media pipeline › Troubleshooting, `/media/troubleshooting?video=<id>`; that video's failed job is listed however old). They read it from
  `GET /api/media/failures?ids=` (admin-api adds the imported file's name). A video counts as failed when its
  upload or Bunny did, or when its R2 transcode did while Bunny's copy plays. When the file is the cause,
  Errors offers no Retry and the other pages ask first.
- **Start failures are kept.** When a start fails the queue consumer notes it on the video's
  transcoder (`noteStartFailure`), so a job that never started shows "Start failed, retrying", the
  reason and the next try instead of a bare "queued".
- **Right now:** containers in use out of `max_instances` and their health (Containers API), the
  transcode queue's and the DLQ's backlog (GraphQL `queueBacklogAdaptiveGroups`, latest minute of the
  last 15), and the jobs waiting with the oldest wait (`media_jobs`).
- **Log lines:** warn/error lines of the media Worker (`$workers.scriptName`) and every line of the
  transcoder container (`$container.applicationId`) from Workers Observability, last 1, 6 or 24 h,
  filtered by a video or job id. admin-api builds every query from our own names
  (`mediaNames()` in `apps/admin-api/src/lib/media-troubleshoot/cloudflare.ts`); the browser only
  sends an id (checked against `^[A-Za-z0-9-]{8,64}$` on both sides), never a filter. URL query
  strings and credentials are scrubbed before a line leaves admin-api (`scrubOpsText`, from #1407).
- **Retry now / Cancel** (per job, confirm dialog): audited per video (`media:video:<id>`), then a
  queued admin job (`media.transcode-retry` / `media.transcode-cancel`, retry with backoff, DLQ). Retry
  now runs a waiting retry at once, re-sends a job that never started (same job id), or queues a failed
  or cancelled one again. Cancel stops the container, marks the job cancelled, deletes what it wrote
  and records `r2.status = cancelled` (the owner sees "failed"; Bunny keeps playing), so the sweep
  never re-queues it. A job that gives up flags the Errors page with Retry.
- **Stalls** (api-videos 10-minute sweep, `flagStalledTranscodes`): a running job with no word from its
  container for 10 min, a retry 5 min past its time, or a job queued over 30 min raises one Errors page
  item `media-transcode:<videoId>` with "Retry now" and a link to the panel (`/media/troubleshooting?video=<id>`).
  Reported once per stall, so a dismissed item stays dismissed; resolved when the job finishes or is
  cancelled.

**The Cloudflare token.** A super admin sets it in the panel. Create it in the Cloudflare dashboard
(My Profile → API Tokens), scoped to the account, with read permissions only: **Workers
Observability: Read**, **Containers: Read**, **Queues: Read**, **Account Analytics: Read**. Save runs a
test and lists any permission it lacks; "Test again" repeats it. It is stored sealed in admin-api's
`site_settings` (`ops:cloudflare-troubleshoot-token`, AES-GCM with a key derived from
`INTERNAL_API_KEY`), never returned, shown by its last 4 characters, and every set/replace/test/remove
is audited (`media:troubleshoot-token`). After `INTERNAL_API_KEY` is rotated the panel says the token
can no longer be read and it has to be set again. Without a token the panel says so in plain words
and shows the jobs from our own records; nothing fails.

**Running cost.** While the page is open and visible it refreshes every 30 s: one admin-api request,
small D1 reads and up to one transcoder Durable Object call per listed job (30 at most), and with a
token 5 Cloudflare API calls (applications, instances, queues list, 2 GraphQL), cached 20 s in
admin-api. Log lines are 2 Observability queries, only when asked for. The stall sweep adds the same
Durable Object calls every 10 min, only while jobs are queued or running. Cloudflare API calls are not
billed and the rest is well inside the Workers plan: about $0 a month.

## Public MP4 (search engines' contentUrl)

Every transcode also writes one progressive MP4, `<prefix>/video.mp4`: a stream copy of the 480p
rung (360p for a smaller source), never a second encode (#1181, D-SEO-11). For a public video the
API gives it as `contentUrl` (`publicMp4Url`), and the watch page's VideoObject carries it (#1201).
Private and unlisted videos have it too, under `priv/`, and never expose it.

- **Backfill** (#1182): renditions made before #1181 get it with a remux-only job (`kind: 'mp4'`
  on the transcode queue → `Transcoder.remuxMp4`: the container reads the rung's init and segments
  from R2, remuxes, writes `video.mp4`; api-videos records `r2.result.mp4` only if the rendition is
  still the same rev and access). No new rev; playback never notices.
  ```bash
  node --experimental-strip-types scripts/release/mp4-backfill.ts start --env qa            # dry run: one line per video
  node --experimental-strip-types scripts/release/mp4-backfill.ts status --env qa --run <id>
  node --experimental-strip-types scripts/release/mp4-backfill.ts start --env qa --apply    # queue the jobs
  ```
  Candidates come from `media_jobs` (one primary-key page per message), jobs start 30 s apart. With `--by-views`
  the most viewed public videos go first (ready `media_jobs` joined to `search_videos`, keyset on views, then id).
  The script is for QA and stage only (it refuses production).
- **Make missing MP4s (production, and anywhere else):** a super admin presses **Make missing MP4s (most viewed
  first)** on the videos admin's Media › Progressive MP4s tab (admin-api `GET|POST /api/media/mp4-missing`, audited
  `media:mp4-missing`; api-videos `lib/media/mp4-missing.ts`). It pages public, ready videos by views on the
  processing-check queue and gives each one without its MP4 the remux-only job on the transcode queue (its retries,
  backoff and dead-letter queue), 30 s apart. Safe to press twice: a run still going (a page within 30 min) is shown
  instead of a new one, and every video is claimed in `global_settings` `ops/mp4-remux/<id>.json` for 6 h (shared
  with X's stable MP4 and Retry), so nothing is queued twice. The tab shows Looked at, Queued, Done, Failed and
  Waiting (job ends recorded under `ops/mp4-missing/runs/<runId>/{done,failed}/`), and each failure links to its
  Errors page item, whose **Make the MP4 again** queues it again (a success moves it to Done).
  Videos shared to X do not wait for a run: X's stable MP4 (`/media/v/{id}.mp4`, docs/embeds/README.md) queues
  their remux when X asks for it.
- **Uploads:** a container upload with a Content-Length is streamed into R2 (`src/uploads.ts`); the
  MP4 of a long video is larger than a Worker's 128 MB.
- **Rate limit:** `/pub/*` is served by the R2 custom domain with no Worker, so the limit is a zone
  rate-limit rule (`scripts/media-cdn/apply.ts`, step `ratelimit`): path `/pub/*/video.mp4`, 10
  requests per 10 s per IP, block (the Free plan allows one rule, 10 s periods and block only). It
  needs **Zone WAF Edit** on the token; without it the step prints the rule to add by hand.
- **Cache:** the Free plan caches files up to 512 MB, so the MP4 of a video longer than about an hour
  is served from R2 on every request (Class B reads; the rate limit bounds them).
- **Cost:** the Operations page's R2 tab has its own line, `al-ummah-now-media[-env] video.mp4`
  (cost-monitor: the bucket's `%/video.mp4` reads, taken out of the bucket's own row).

## Rollback

- **Viewers:** set the delivery switch (admin, per env) to `bunny`. That is immediate, and nothing
  else changes.
- **Pipeline:** set "Transcode new uploads" off in the same setting. Running jobs finish, and no new
  ones start.
- **Worker:** `wrangler rollback` on `al-ummah-now-media-<env>`. The R2 objects stay.

## Costs to watch

- **Container seconds:** recorded per job (`r2.containerSeconds`).
- **R2:** storage and operations, for both media buckets.
- **Media host:** requests and cache status.

All three appear on the admin Delivery comparison page. For unit-cost projections at scale, see the cost
model in the plan.

**What each video cost to bring in:** Actions → **Upload costs** (`.github/workflows/upload-costs.yml`,
`scripts/ops/upload-costs.ts`; env and days, default 30). Read-only. Per video, grouped by channel, newest
first: upload path (Move from YouTube, social import, link pull, backfill copy, upload), length, renditions,
objects and bytes written to R2 (original parts + manifest, rendition objects incl. segments), Class B reads
of the transcode (estimated: source parts × attempts), container seconds (every attempt), requests, Bunny
storage of a Bunny copy (estimated from the source size) and a backfill's Bunny egress, and AI captions,
each priced with the Cost rates of its day; channel subtotals, a grand total, and the share of Cloudflare's
own media figure for the window (`usage-report.ts`: media buckets + containers) the videos do not explain.
The log shows totals only; the per-video JSON, HTML and CSV are sealed in the artifact
(`gh run download <run> -n upload-costs-production -D <folder>`, then
`node --experimental-strip-types scripts/ops/open-report.ts <folder>/report.html.sealed.json > report.html`;
delete the opened copies when done). Web, Studio and app uploads are one path: the record does not keep the client.
