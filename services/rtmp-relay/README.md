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
3. Its settings are `deploy/qa.env` and `deploy/production.env` (names and limits, nothing secret). For another server,
   start from `deploy/relay.env.example` (1 GB of memory) or `deploy/relay.env.4gb.example`.
4. Let CI deploy to it: [CI's access](#cis-access-to-the-server). Then run **RTMP relay: deploy** with `deploy`.
5. `https://<relay>/healthz` answers `{"ok":true,…}` once the certificate is there.
6. Set `LIVE_RTMP_URL` to `rtmps://<relay>/qa` in `apps/api-videos/wrangler.qa.jsonc`, try OBS on QA, then follow
   [Move the server from QA to production](#move-the-server-from-qa-to-production).

The image is public code, but GitHub makes a new package private: after its first publish, an organization owner sets
**Packages → rtmp-relay → Package settings → Change visibility → Public** once.

## Update and go back

Every merge that changes the relay publishes an image. **The next release puts it on the server**, together with
`deploy/production.env`; a release that changed neither leaves the relay alone. By hand: Actions → **RTMP relay: deploy** → Run
workflow, on `main`:

| `action` | |
|---|---|
| `status` | what runs, how many streams are live, until when the certificate is valid. Changes nothing |
| `deploy` | the settings you choose, with the newest image on main or the one you name |
| `rollback` | the image and settings before the last change |

- **Nobody is cut off.** While somebody is live the run stops and says so; after a release it waits up to 3 hours for a
  quiet moment. `now` goes on all the same: encoders reconnect within seconds.
- **It counts as done only when it works**: the program is healthy, its name has a valid certificate and the live edge
  answers. Otherwise the image and settings from before come back by themselves, and the run fails.
- The server updates its system by itself and restarts, when needed, at a moment with nobody live. Go and library fixes
  arrive as Dependabot pull requests: merge, and the next release deploys them.

Root can do the same without CI: `deploy/deploy.sh root@<server> deploy|rollback|status|logs`, with the settings in
`deploy/relay.env` (git ignores it) or in the file `RELAY_SETTINGS` names.

## CI's access to the server

`deploy/allow-ci.sh root@<server> <CI's public key file> <our domain>` gives it, in one connection as root. The relay is not
touched. CI then signs in as `relay-deploy`, and whatever its key asks for, the server starts one program,
`deploy/server-deploy.sh`. That takes an image of ours by its checksum, names in our domain and a few numbers. There is no
shell, no copying of files and no forwarding, and it prints no address, stream or log, because the run's log is public.

The GitHub environment `rtmp-relay` holds what CI needs. Only `main` and release tags may use it, never a pull request.

| | |
|---|---|
| secret `RELAY_DEPLOY_KEY` | the private half of a key made for this alone |
| secret `RELAY_SERVER` | the server's address |
| variable `RELAY_HOST_KEY` | the server's own key, `ssh-ed25519 …`. A server with another key is refused |

**What still needs root**: `allow-ci.sh` again after a change to `server-deploy.sh` or `compose.yml` (CI cannot send them: who
writes those is root), a new CI key, `setup.sh`, and `logs`.

**A new key** (once a year, or when it may have leaked), in an empty private folder:

```
ssh-keygen -q -t ed25519 -N '' -C ci@rtmp-relay -f key
deploy/allow-ci.sh root@<server> key.pub <our domain>     # the old key stops working
gh secret set RELAY_DEPLOY_KEY --env rtmp-relay < key
rm key
```

## Move the server from QA to production

One server serves one environment: a shared one would give production every relay update at the same moment as QA. So the
server is QA's until OBS has worked there, and then becomes production's. `<qa>` is the relay's QA name and `<prod>` its
production name. Do the steps in this order; each one can wait.

1. [ ] The **Live on QA** run (Actions → RTMP relay → Run workflow, tick `qa`) passed with the image that is on the server.
       Keep that image's address: the `status` run shows it.
2. [ ] **QA off first**: remove `LIVE_RTMP_URL` from `apps/api-videos/wrangler.qa.jsonc`, merge, wait for the QA deploy.
       Studio on QA shows the HTTPS settings again.
3. [ ] Cloudflare DNS: an **A** record for `<prod>` with the server's address, **DNS only**, no AAAA. Wait until
       `dig +short <prod>` answers it.
4. [ ] Run **RTMP relay: deploy** with `deploy`, settings `production`, the image of step 1, and `move` ticked. It gets the
       certificate for `<prod>`, checks the way to production's live edge, and deletes QA's certificate and its key. If any
       of that fails, the server is QA's again. Its summary shows `"edgeOk": true`.
5. [ ] `https://<prod>/healthz` answers `{"ok":true,…}`. An encoder with a made-up key (a random UUID, `.1.` and 32 characters)
       is refused at once.
6. [ ] Delete the DNS record of `<qa>`. `https://<qa>/healthz` no longer answers.
7. [ ] Production on: `LIVE_RTMP_URL` = `rtmps://<prod>/live` in `apps/api-videos/wrangler.jsonc`, merge, release.
8. [ ] Check it without test data on production: five minutes after the release the admin **Errors** page has no item about the
       relay. The first real stream is the last check: its Go live page shows `rtmps://<prod>/live`, and the `status` run shows
       one stream while it is live.

**The way back**

- *Production has a problem with RTMP*: remove `LIVE_RTMP_URL` from `apps/api-videos/wrangler.jsonc` and release. Creators see
  the HTTPS settings again. A bad relay update alone needs only the `rollback` run.
- *The server becomes QA's again*: first the point above, and `status` shows nobody live. Then steps 3 to 6 with the names
  swapped and settings `qa`, and `LIVE_RTMP_URL` back in `apps/api-videos/wrangler.qa.jsonc`. Releases leave the relay alone
  while the server is QA's.

After the move, relay updates are proven by the workflow's own jobs (encoder to player with ffmpeg and OBS, load, server
setup) before a release deploys them. A change those cannot cover needs a QA server for a while.

## When something is wrong

api-videos checks `https://<relay>/healthz` every minute. After three failures in a row the admin **Errors** page shows
"The RTMP relay for live streams does not work"; it closes by itself when the relay is back.

1. Actions → **RTMP relay: deploy** → `status`
   - **The server cannot be reached**: look at it in the Hetzner console; restart it there. If SSH alone fails, Hetzner's
     firewall may keep CI out: CI has no fixed address, so port 22 must be open to all. Only keys sign in there.
   - **`state` is not healthy**: `rollback` if it was updated; `deploy/deploy.sh root@<server> logs` says why.
   - **`edgeOk` is false**: the relay cannot reach the live edge. Check the live edge first; the relay recovers by itself.
   - **`certificateEnds` is null or past**: the name does not point at the server, or its DNS record is not grey.
2. One creator cannot go live: find the stream's session id in `deploy/deploy.sh root@<server> logs`. The `reason` says what to change in OBS.
3. **To switch RTMP off**: remove `LIVE_RTMP_URL` and deploy api-videos. Studio shows the HTTPS settings again; streams
   already on air go on.
4. **Server lost**: nothing on it is worth saving. Create a new one, change the A record, give CI access (with the new
   server's address and key in the environment), deploy.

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
code and plays the result with the site's player; real OBS too. `e2e/qa.ts` does it on the deployed QA, by hand only. `e2e/load.mjs` measures the load, `e2e/server-test.sh` the setup and deploy scripts on throwaway servers.
All run in `.github/workflows/rtmp-relay.yml`; deploying is `.github/workflows/rtmp-relay-deploy.yml`.
