# Slow line

A small proxy that behaves like a slow, broken internet line, for tests of uploads. Node 20 or newer, no packages,
`slow-line.mjs`. It shapes only the connections made through it, never the computer's network.

```bash
node scripts/slow-line/slow-line.mjs --line slow-broken --port 9400 --control 9401 --target 127.0.0.1:3086
```

It prints one JSON line when it is ready: `{"port":9400,"url":"http://127.0.0.1:9400","control":"http://127.0.0.1:9401"}`.
Leave the ports out to get free ones.

## Lines

| `--line` | Up | Down | Delay (round trip) | Breaks |
|---|---|---|---|---|
| `very-slow` | 64 kbit/s | 256 kbit/s | 800 ms | none |
| `slow-broken` | 128 kbit/s | 512 kbit/s | 600 ms | each connection cut after 20 to 90 s |
| `comes-and-goes` | 1 Mbit/s | 4 Mbit/s | 200 ms | 60 s on, 120 s off |
| `good` | 50 Mbit/s | 50 Mbit/s | 40 ms | none |

Change one number with `--up`, `--down` (bit/s), `--delay` (ms), `--cut 20-90`, `--on 60 --off 120` (s).
`--scale 20` makes the line 20 times faster and its times 20 times shorter: the same story in a short test.
The cuts are the same for the same `--seed`. All connections share the one line.

`--cut-mode reset` (default) breaks the connection for both sides. `silent` is a phone that lost its signal:
nothing moves any more and neither side is told.

## The edge

`--edge` (with `--target`) puts Cloudflare's edge in front of a local server: a request reaches the server only when all
of its body is there. **Use it for every test of uploads against a local server.** Without it the server sees pieces that
are lost in reality, and a test passes that fails for people. Against QA it is not needed: the real edge is there.
In JavaScript: `startEdge` in `edge.mjs`.

## How a client uses it

1. **As its HTTP proxy.** Works with https servers, TLS stays between client and server.
   - Rust `reqwest`: `HTTPS_PROXY=http://127.0.0.1:9400` (`HTTP_PROXY` for http), or `Proxy::all(url)`.
   - Android emulator: `emulator -avd <name> -http-proxy http://127.0.0.1:9400`, or in the test's client the proxy
     `10.0.2.2:9400`.
   - Apple: `URLSessionConfiguration.connectionProxyDictionary` with `HTTPSEnable: 1`, `HTTPSProxy: "127.0.0.1"`,
     `HTTPSPort: 9400` (and `HTTPEnable`, `HTTPProxy`, `HTTPPort` for http). Do not change the Mac's own network settings.
   - `curl -x http://127.0.0.1:9400 https://…`
2. **As the server itself.** With `--target host:port` give the client `http://127.0.0.1:9400` as its base URL.
   For http servers only.

## Control, from any language

| Request | Does |
|---|---|
| `GET /stats` | bytes that passed (`up`, `down`), `connections`, `cuts`, `refused`, `online`, `seconds` |
| `POST /cut` | breaks every open connection now |
| `POST /offline`, `POST /online` | no internet, and back; ends the line's own on and off times |
| `POST /quit` | prints the numbers and stops |

`up` divided by the file size is the rule "at most 1.15 times the file" (it includes headers and TLS).
In JavaScript import `startSlowLine`, `LINES` and `scaleLine` instead.

The sender's system keeps some data in its own send buffer, so an app can believe it sent up to a few hundred KB more
than what passed. Trust `up`, and what the server answers, not the app's own count.

## In another repository's CI

```yaml
- uses: actions/checkout@v7
  with: { repository: Al-Ummah-Now/AlUmmahNow, path: slow-line, sparse-checkout: scripts/slow-line }
- run: |
    node slow-line/scripts/slow-line/slow-line.mjs --line slow-broken --port 9400 --control 9401 &
    curl --retry 20 --retry-connrefused --retry-delay 1 -sf http://127.0.0.1:9401/stats
```
