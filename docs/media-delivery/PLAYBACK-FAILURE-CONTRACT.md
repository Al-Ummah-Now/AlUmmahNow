# Playback failure reports: the client contract

Every player that gives up on a video source reports it to the videos API. The report carries the
**request** it made and the **response** it got. api-videos keeps it per video with **who** sent it:
a real viewer, a bot or crawler, or unknown. Only real viewers' failures raise an item on the videos
admin Errors page. The web player has built this since #2626. The Core (Rust), Apple and Android
players build it against this page. Owner rules, 2026-12-20: "always record the request and
response"; "we need to know which is which".

Server code: `apps/api-videos/src/endpoints/video/videoPlayback.ts` and
`apps/api-videos/src/lib/media/playback-failures.ts`. Shared rules: `packages/shared-types/src/playback-failure.ts`
(`redactSignedUrl`, `sanitizeResponseHeaders`, `scrubPlaybackCapture`, `playbackClientOf`). Web
reference client: `apps/web/src/lib/video/manifest-capture.ts`.

## 1. When to report

The player plays `sources[0]` of the video answer. A source **fails** when any of these happens:
- its playlist (HLS master, or the MP4) answers 4xx or 5xx;
- the request fails with no answer (network, TLS, or CORS on the web);
- the decoder fails twice: report on the second failure, after one reload at the same position;
- it stalls for 15 s.

When a source fails, the player moves to the next source at once and sends **one** report for the
failed source. A player that has run out of sources waits for the report's answer and plays the
sources it lists. Report each source at most once per video load.

## 2. The request

```
POST /api/videos/{id}/playback
Authorization: Bearer <access token>      (when signed in; signed-in reporters always count as viewers)
X-AUN-Client: <app>/<version> (<os> <osVersion>)   e.g. "aun-ios/2026.12.20 (iOS 18.2)", "aun-android/2026.12.20 (Android 15)"
Content-Type: application/json

{
  "exclude": "bunny",            // every provider that failed so far in this load, comma separated, in order; the last is the one being reported
  "reason": "manifest_4xx",      // manifest_4xx | manifest_5xx | network | cors | decode | unsupported | stall_timeout | other
  "status": 403,                 // the HTTP status of the failed playlist request; omit (or null) when there was none
  "capture": { … }               // section 3; omit when the player has nothing to capture (decode, stall)
}
```

- `GET /api/videos/{id}/playback?exclude=…&reason=…&status=403` is the same report without a
  capture. Clients that cannot send a body yet use it.
- The answer is always the video's remaining playable sources, the same shape as the video's own
  answer: `{ id, playUrl?, thumbnailUrl?, delivery: { source }, sources: [{ provider, src, type }] }`.
  An empty `sources` means nothing is left to play: show the error screen.
- The report is never refused. Only its counting is rate limited: 6 a minute per video and 6 per
  client network.
- The whole `capture` must serialise to at most **16 KB**. A larger capture is dropped; the report
  still counts, with its status.

## 3. The capture

```jsonc
{
  "at": "2026-12-20T14:03:12.418Z",                  // when the failed request was sent (ISO, UTC)
  "request": {
    "method": "GET",
    "url": "https://vz-215a1ffd-a5a.b-cdn.net/[signed, expires 2026-12-20T20:00:00.000Z, valid at request: yes]/<videoId>/playlist.m3u8",
    "refererOrigin": "https://videos.alummahnow.net",  // the Referer's origin only, if one was sent; never its path
    "origin": "https://videos.alummahnow.net",         // the Origin header, if one was sent
    "userAgent": "AlUmmahNow/2026.12.20 CFNetwork/1568 Darwin/24.2.0",   // the user agent of the request, ≤ 300 characters
    "range": "bytes=0-1023"                            // only "bytes=<n>-<n>", if one was sent
  },
  "response": {
    "status": 403,                                     // null when there was no HTTP answer (never a made-up status)
    "statusText": "Forbidden",                         // HTTP/2 has none: omit it
    "headers": "server: BunnyCDN-DE1-1077\r\ncdn-requestid: 8c2f…\r\ncontent-type: text/html\r\n",  // as received; an object { name: value } is accepted too
    "body": "<html><head><title>403 Forbidden</title>…",   // the first 2048 characters of the body as text; omit for binary bodies
    "timingMs": 182,                                   // from sending the request to the end of the answer (or the failure)
    "opaque": true                                     // only when status is null: there was no answer the player could read
  }
}
```

### Redaction: done on the device, and again on the server

| What | Rule |
|---|---|
| Signed path tokens (Bunny `/bcdn_token=<sig>&expires=<ts>&token_path=<p>/…`) | Replace the token segment with `[signed, expires <ISO of ts>, valid at request: yes\|no]`. "yes" when `expires` was still in the future at `at`. Keep the scheme, host and the rest of the path. |
| Signed query parameters | Drop `token`, `expires`, `exp`, `token_path`, `sig`, `signature`, `hmac`, `verify`, `hdnts`, `policy`, `key-pair-id`, every `x-amz-*`, and any other query parameter that carries a signature. Append ` [signed, expires <ISO>, valid at request: yes\|no]` after the URL when there was an expiry. |
| User info in a URL (`user:pass@`) | Drop it. |
| Request headers | Send only the fields above. Never send `Cookie`, `Authorization`, the access token, or any IP address. |
| Response headers | Leave out `set-cookie`, `cookie`, `authorization`, `x-forwarded-for`, `cf-connecting-ip`, `true-client-ip`, `forwarded`, `x-client-ip` and `x-real-ip`. Send at most 40 headers, each value at most 300 characters. |
| Body | Text only, at most 2048 characters, cut there. |
| Anything that is not an http(s) URL | Send `[not a URL]`. |

The server applies the same rules again (`scrubPlaybackCapture`), so a client bug cannot store a
signature. A client must still redact first: the signed URL must not leave the device.

### Where the data comes from

| Platform | Request and response |
|---|---|
| Web (`hls.js`/VHS) | The VHS `xhr.onResponse` hook, `getAllResponseHeaders()`. CORS shows only the headers Bunny exposes; a CORS or network failure has status 0, which is sent as `status: null, opaque: true`. |
| Apple (AVPlayer) | `AVPlayerItemErrorLog` events give the URI, status and server address. For the headers and body, load the master playlist once more with `URLSession` (same URL, same headers) only after a failure, and capture that answer. `AVPlayerItemAccessLog` gives the timing. |
| Android (Media3/ExoPlayer) | `HttpDataSource.InvalidResponseCodeException` gives `responseCode`, `responseMessage`, `headerFields` and `responseBody`; the `DataSpec` gives the URI and headers. `LoadEventInfo.loadDurationMs` gives the timing. |
| Core (Rust, Desktop/TV) | The HTTP client's response: status, reason, headers and the first 2 KB of the body. |

## 4. Who sent it (classification inputs)

api-videos classes every report with `playbackClientOf`:

1. **Signed in** (a valid bearer token) → **viewer**.
2. **Verified bot** → **bot**. For a report that reached api-videos directly, this is Cloudflare's
   `cf.botManagement.verifiedBot` or `cf.verifiedBotCategory`. A report that came through the web
   uses the `X-AUN-Viewer-Bot` header, which the web sets from its own request's category.
3. **User agent** (the web's forwarded `X-AUN-Viewer-UA`, else the request's `User-Agent`) that
   matches the crawler/headless/script pattern (`bot`, `crawl`, `spider`, `preview`,
   `headlesschrome`, `curl/`, `python-requests`, …) → **bot**.
4. **`X-AUN-Client`** naming one of our apps (`aun-ios`, `aun-android`, `aun-desktop`, …) → **viewer**,
   with the app and version stored.
5. A browser user agent → **viewer**; nothing usable → **unknown**.

Native players therefore must send `X-AUN-Client` on the report (and on every API call). Only the
web may send `X-AUN-Viewer-UA` and `X-AUN-Viewer-Bot`; native apps never set them.

## 5. What is kept, and where it shows

- Rows live in D1 `playback_failures`: the newest 20 per video, for 30 days. The 30-day counts live in
  `playback_failure_daily` (per video, day, class and status), so the split stays exact.
- **Real viewer** → one Errors page item per video, `media-playback-failed:<videoId>`: "Viewers could
  not play this video", "<Provider> answered 403 Forbidden for its playlist. Real viewers: N failures
  (403 ×N) · Bots: M (last 30 days)".
- **Bot or unknown** → stored and listed under Media › Playback failures, marked Quiet. Never raised.
- Admin: Media › Playback failures lists every video (filters: All, Real viewers, Bots only). A video
  opens its kept attempts, each with its request and response; the Errors item shows the latest one.

## 6. Tests every client ships

- Redaction: a Bunny path token and a query-signed URL come out with no signature, the right expiry
  and the right yes/no; userinfo is gone; non-URLs become `[not a URL]`.
- Capture: a 403 with headers and a body (cut at 2048); a failure with no answer gives
  `status: null, opaque: true`; a 2xx gives no capture.
- The report: `POST /api/videos/{id}/playback` with `exclude`, `reason`, `status` and `capture`; the
  `X-AUN-Client` header is set; no Cookie, Authorization value or IP is in the capture.
