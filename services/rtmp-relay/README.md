# RTMP relay

Lets a creator go live from OBS (or any RTMP encoder) with our own live streams. Cloudflare takes no RTMP, so this small
program does, on one server of ours:

```
OBS ── RTMPS ──▶ relay ── HTTPS, 2-second pieces ──▶ live edge (Cloudflare) ──▶ viewers, recording
```

It re-encodes nothing and stores no video. Viewers never touch it. It holds no Cloudflare, storage, database or admin
secret: the live edge checks each stream key, the relay only passes it on.

The app side is `LIVE_RTMP_URL` in api-videos (`apps/api-videos/src/lib/live/relay.ts`). While that is unset, nothing
about RTMP shows anywhere.

## What the creator pastes in OBS

Settings → Stream → Service **Custom**. Studio's Go live page shows both values.

| OBS | Value |
|---|---|
| Server | `rtmps://<relay>/live` (the same for every stream) |
| Stream key | `<session>.<version>.<secret>` (secret, one per stream) |

Works with H.264 (Baseline, Main or High) and AAC sound, or no sound. A key frame every 2 seconds is best; up to 12
seconds works, with more delay. H.265, AV1, HE-AAC, MP3, Opus and sound without a picture are refused.

Only the encrypted address is offered. Plain RTMP would send the stream key in clear across the internet; the program can
do it (`RELAY_PLAIN_ADDR`), but nothing here opens it.

## What happens when…

| | |
|---|---|
| the key is wrong or the stream has ended | refused before the encoder goes live, so OBS shows an error |
| **End stream** in Studio | OBS is cut off within about 7 seconds and refused when it retries |
| OBS loses its connection and returns | the stream goes on; the recording has both parts, even with another picture size |
| the relay restarts | the same; about 5 seconds are lost |
| the live edge does not answer | up to 30 seconds of video wait (less with many streams on air); after 60 seconds OBS is cut off |
| two encoders use one key | the first stays; the second takes over only when the first is silent for 3 seconds |
| one encoder sends rubbish or too much | only that connection ends |

## Set it up (once)

You need `jq`, `curl`, an SSH key, and a Hetzner Cloud **Read & Write** API token for an otherwise empty project.

1. See which types can be ordered, and today's prices: `HCLOUD_TOKEN=… deploy/create-server.sh check`
2. Create the server: `HCLOUD_TOKEN=… deploy/create-server.sh <type> <location> ~/.ssh/<key>.pub <your address>/32`.
   It prints the server's address. **Then delete the token in the Hetzner console**; nothing needs it any more.
   (The SSH address can be changed later in the console: Firewalls → `rtmp-relay`.)
3. In Cloudflare DNS add an **A** record for the relay's name with that address, **DNS only** (grey cloud). Do this before
   step 4, or the certificate cannot be issued.
4. Copy `deploy/relay.env.example` to `deploy/relay.env`, fill it in, and deploy as below.
5. `https://<relay>/healthz` answers `{"ok":true,…}` once the certificate is there.
6. Set `LIVE_RTMP_URL` to `rtmps://<relay>/qa` for QA, try OBS, then `rtmps://<relay>/live` for production.

The image is public code, but GitHub makes a new package private: after its first publish, an organization owner sets
**Packages → rtmp-relay → Package settings → Change visibility → Public** once.

## Update and go back

Every merge that touches this folder publishes an image; the workflow run's summary shows the exact command.

```
deploy/deploy.sh root@<server> deploy ghcr.io/al-ummah-now/rtmp-relay@sha256:…
deploy/deploy.sh root@<server> rollback
deploy/deploy.sh root@<server> status
```

It refuses while somebody is live (`--now` overrides). An image that does not become healthy is replaced by the one before
it. The server updates Debian by itself and restarts, when needed, at a moment with nobody live. Go and library fixes
arrive as Dependabot pull requests: merge, then deploy.

## When something is wrong

api-videos checks `https://<relay>/healthz` every minute. After three failures in a row the admin **Errors** page shows
"The RTMP relay for live streams does not work"; it closes by itself when the relay is back.

1. `deploy/deploy.sh root@<server> status`
   - **No SSH answer**: look at the server in the Hetzner console; restart it there. If SSH alone fails, your address
     changed: put the new one in the firewall.
   - **Container restarting**: `deploy.sh … logs`; after an update, `rollback`.
   - **`edgeOk` is false**: the relay cannot reach the live edge. Check the live edge first; the relay recovers by itself.
   - **`certificateEnds` is 0 or past**: the name does not point at the server, or its DNS record is not grey.
2. One creator cannot go live: find the stream's session id in `logs`. The `reason` says what to change in OBS.
3. **To switch RTMP off**: remove `LIVE_RTMP_URL` and deploy api-videos. Studio shows the HTTPS settings again; streams
   already on air go on.
4. **Server lost**: nothing on it is worth saving. Create a new one, change the A record, deploy.

Stream keys are never logged, and addresses only in part.

## How many streams

**25 at once** is the limit set for a server with 1 processor and 1 GB of memory. Measured in CI on 2026-12-24: one processor,
640 MB for the container, 6 Mbit/s a stream, encrypted on both sides.

| Streams | Processor | Memory | In / out |
|---|---|---|---|
| 10 | 4 to 6 % | 43 MB | 62 / 61 Mbit/s |
| 25 | 9 to 15 % | 84 MB | 154 / 153 Mbit/s |
| 25, live edge away for 15 s | 10 to 16 % | 522 MB | nothing lost |
| 50 | 18 to 28 % | 156 MB | 307 / 306 Mbit/s |
| 50, live edge away for 25 s | 21 % | 542 MB | keeps running, loses some video |

Memory is what limits it, and only while the live edge is away: the unsent video waits there. With 25 streams on air that
covers about 15 seconds, with 12 or fewer the full 30. On a server with 4 GB, `RELAY_MEMORY=2g`, `GOMEMLIMIT=1700MiB` and
`RELAY_MAX_BUFFERED_MB=1000` cover 30 seconds for 40 streams.

One stream at 6 Mbit/s sends 2.7 GB an hour. The 20 TB a month included with a server in the EU are about 7,400 stream hours,
or ten streams day and night. Incoming traffic is free.

## Tests

`go test -race .` covers every case above against a stand-in edge. `e2e/run.ts` runs real ffmpeg against the real live edge
code and plays the result with the site's player. `e2e/load.mjs` measures the load, `e2e/deploy-test.sh` the deploy script.
All run in `.github/workflows/rtmp-relay.yml`.
