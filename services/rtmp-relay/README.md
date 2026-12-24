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

You need an SSH key and a server at Hetzner with Debian 13, Ubuntu 24.04 or Ubuntu 26.04 (x86 or Arm).

1. **The server**, one of:
   - *It already exists.* Add your public key to `/root/.ssh/authorized_keys` on it, then `deploy/prepare-server.sh root@<server>`.
     It changes nothing until your key signs in, then installs Docker and security updates, closes every port but 443 and
     22, and turns password sign-in off. If the key fails afterwards, passwords come back after 3 minutes, or when
     the server restarts before that. Safe to repeat.
   - *A new one*, with `jq`, `curl` and a Hetzner Cloud **Read & Write** API token for an otherwise empty project:
     `HCLOUD_TOKEN=… deploy/create-server.sh check` lists types and today's prices;
     `HCLOUD_TOKEN=… deploy/create-server.sh <type> <location> ~/.ssh/<key>.pub <your address>/32` creates it and prints its
     address. It gets the same setup, and Hetzner's own firewall as well. **Then delete the token** in the Hetzner console.
2. In Cloudflare DNS add an **A** record for the relay's name with that address, **DNS only** (grey cloud), and no AAAA
   record. Do this before step 3, or the certificate cannot be issued.
3. Copy `deploy/relay.env.example` (1 GB of memory) or `deploy/relay.env.4gb.example` to `deploy/relay.env`, fill it in, and
   deploy as below.
4. `https://<relay>/healthz` answers `{"ok":true,…}` once the certificate is there.
5. Set `LIVE_RTMP_URL` to `rtmps://<relay>/qa` in `apps/api-videos/wrangler.qa.jsonc`, try OBS on QA, then to
   `rtmps://<relay>/live` for production in `apps/api-videos/wrangler.jsonc`.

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
it. The server updates its system by itself and restarts, when needed, at a moment with nobody live. Go and library fixes
arrive as Dependabot pull requests: merge, then deploy.

## When something is wrong

api-videos checks `https://<relay>/healthz` every minute. After three failures in a row the admin **Errors** page shows
"The RTMP relay for live streams does not work"; it closes by itself when the relay is back.

1. `deploy/deploy.sh root@<server> status`
   - **No SSH answer**: look at the server in the Hetzner console; restart it there. If SSH alone fails, your address
     changed: put the new one in Hetzner's firewall, if the server has one.
   - **Container restarting**: `deploy.sh … logs`; after an update, `rollback`.
   - **`edgeOk` is false**: the relay cannot reach the live edge. Check the live edge first; the relay recovers by itself.
   - **`certificateEnds` is 0 or past**: the name does not point at the server, or its DNS record is not grey.
2. One creator cannot go live: find the stream's session id in `logs`. The `reason` says what to change in OBS.
3. **To switch RTMP off**: remove `LIVE_RTMP_URL` and deploy api-videos. Studio shows the HTTPS settings again; streams
   already on air go on.
4. **Server lost**: nothing on it is worth saving. Create a new one, change the A record, deploy.

Stream keys are never logged, and addresses only in part.

## How many streams

The limit is **25 at once** with the settings for 1 GB of memory, and **40** with those for 4 GB. Measured in CI on
2026-12-24: one processor, 6 Mbit/s a stream, encrypted on both sides.

| Settings | Streams | Processor | Memory (allowed) | In / out |
|---|---|---|---|---|
| 1 GB | 25 | 9 to 15 % | 84 MB (640) | 154 / 153 Mbit/s |
| | 25, live edge away for 14 s | 10 to 16 % | 522 MB | nothing lost |
| | 50, away for 24 s | 21 to 32 % | 542 MB | keeps running, loses some video |
| 4 GB | 40 | 15 to 16 % | 116 MB (2048) | 246 / 245 Mbit/s |
| | 40, live edge away for 26 s | 18 % | 1586 MB | nothing lost |
| | 80, away for 36 s | 36 % | 1780 MB | keeps running, loses some video |

Memory is what limits it, and only while the live edge is away: the unsent video waits there, for up to 30 seconds. The
processor and Hetzner's shared network have room to spare; every run repeats these measurements.

One stream at 6 Mbit/s sends 2.7 GB an hour. The 20 TB a month included with a server in the EU are about 7,400 stream hours,
or ten streams day and night. Incoming traffic is free.

## Tests

`go test -race .` covers every case above against a stand-in edge. `e2e/run.ts` runs real ffmpeg against the real live edge
code and plays the result with the site's player. `e2e/load.mjs` measures the load, `e2e/server-test.sh` the setup and deploy scripts on throwaway servers.
All run in `.github/workflows/rtmp-relay.yml`.
