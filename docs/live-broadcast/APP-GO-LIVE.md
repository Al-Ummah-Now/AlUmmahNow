# Go live from the Studio apps

Owner, 2026-12-21: every Studio app can go live by itself, **in addition to** OBS and other encoders.
Stories 18.7 (phones and tablets) and 19.7 (Mac, Windows, Linux).

| App | Live page today | To build |
|---|---|---|
| iPhone, iPad, Mac | none | Live page with the encoder settings, and Go live from the camera |
| Android phone, tablet | none | The same |
| Windows, Linux | stream list, encoder settings, OBS export, health, chat | Go live from the camera on that page |

## What a creator does

1. **Live** in Studio, then **Go live**: two choices, *This device* and *OBS or another encoder*.
2. *This device*: a preview of the camera, title, who can watch, chat on or off, camera and microphone pickers. Camera
   and microphone access is asked for here, never at app start.
3. **Go live** starts the stream. On air: time, people watching, connection state, chat, mute, switch camera, **End stream**.
4. **End stream** asks first, then shows the recording when it is ready.

The tier rules (`GET /api/me/creator`, `live`) and creator terms apply as on the web. When the account cannot go live the page
says why, in the web's words, and never mentions site budgets or caps.

## How it is sent

The self-hosted live edge takes HTTPS HLS push (`apps/api-videos/src/lib/live/edge.ts`), so an app needs no RTMP or SRT
library and no new server. The app encodes with the device's hardware encoder and sends files with `PUT`:

`{url}/{streamKey}/…` from `GET /api/live-streams/:id/ingest?protocol=https-hls`

| File | When |
|---|---|
| `master.m3u8` | once, before the first segment; again after a reconnect |
| `720/init.mp4` | once per encoder start; a restart uses `init_<number of its first segment>.mp4` with `#EXT-X-DISCONTINUITY`, and then the recording uses it from that segment on |
| `720/seg_<n>.m4s` | every 2 s; numbers never repeat in a session, so the first is the Unix time in seconds |
| `720/index.m3u8` | after each segment it lists, never before; the last 6 segments |

- H.264 Main and AAC-LC 48 kHz, a key frame at the start of every segment, 1280x720 at 30 fps (720x1280 upright).
- 2.5 Mbit/s to start. The bitrate drops when segments take longer than their own length to send, and recovers slowly.
  The size of the picture does not change during a stream.
- Unsent segments wait in memory up to 30 s of video, then the oldest are dropped and a discontinuity is written.
- Every encoder start after the first skips one segment number. The recording (`lib/live/finalize.ts`) has no other way to know
  about a restart: it writes a discontinuity only where the numbers skip.
- A restart keeps the encoder settings identical (codec profile, picture size, frame rate, sample rate): the recording names one
  init file for all of its segments.
- `201` stored. `410` the stream ended elsewhere: stop and show the end. `403` or `404`: read the ingest settings once
  more, then stop with an error. `5xx` or no answer: retry with backoff while the queue lasts.
- The stream key is never logged, shown on this page, or put in an error report. Other failures are reported with the
  request and response, key removed.

OBS over HTTPS (`apps/web/src/lib/live/obs-recording.ts`, and the same profile from Studio for desktop) sends MPEG-TS pieces,
`720/seg_<n>.ts`, and no init file: OBS ends its output for good when a request for an init file fails. The edge serves each
piece by its name (`.ts` as `video/mp2t`, the rest as `video/mp4`). A playlist cannot hold MPEG-TS after fragmented MP4, so the
recording of a stream that changed from one to the other is the longer part. OBS that still sends with the settings before
that is found by its init file, sent with every piece (`lib/live/old-obs.ts`), and the Go live page says to set it up again.

| Platform | Capture | Encode and package |
|---|---|---|
| Apple | `AVCaptureSession` | `AVAssetWriter` with the `mpeg4AppleHLS` profile (segments from the delegate) |
| Android | CameraX | `MediaCodec`, fragmented MP4 |
| Windows | `MediaCapture` | Media Foundation H.264 and AAC, fragmented MP4 |
| Linux | GStreamer (`pipewiresrc`, `v4l2src`) | the GStreamer encoders the editor uses, `cmafmux` |

## Which server takes it

Bunny Live takes only RTMP, so an app asks for its settings with `protocol=https-hls`. A stream given to Bunny moves to the
self-hosted edge when nothing has been sent to it yet, also when it was made on the website. The app must check `protocol` in
the answer: it is still `rtmp` when another encoder is already on air, or when the self-hosted edge takes no streams. The app
then says it cannot go live from this device now, and OBS still can.

## Interruptions

- **iPhone and iPad:** the camera stops when the app leaves the screen. The app says so before going live, ends no stream by
  itself, and continues on return. A call pauses sound and picture in the same way.
- **Android:** a camera and microphone foreground service keeps the stream on air, with an ongoing notification that has End stream.
- **Desktop:** closing the window while on air asks first.

## Tests

- Unit: playlist writer, segment numbers, queue, bitrate steps and every answer above, against a fake edge.
- CI on each platform: a synthetic camera sends 20 s to the local stack's edge; the playlist must play and the recording must
  hold every segment.
- Release: the web's real stream test stays (`live-stream.player.spec.ts`).

## Not included

Screen sharing, several cameras at once, guests, and going live from the website's Studio in a browser.
