/**
 * Fakes of the third parties the local stack's workers call (registered in outbound.ts FAKES), and
 * the fake CDN the browser reaches (an HTTP server on PORTS['fake-cdn']; Playwright routes the
 * real CDN hosts to it, see apps/web/e2e/local-stack.ts).
 *
 * - Bunny Stream API (video.bunnycdn.com): create/get/update/delete/list videos, raw PUT upload,
 *   TUS (/tusupload: create, HEAD, PATCH with offsets, DELETE), thumbnails, statistics.
 * - Encoding on demand: an upload that completes is "processing"; it becomes encoded (status 4,
 *   with the duration/size read from the uploaded MP4) after FAKE_BUNNY_ENCODE_MS (default 2000),
 *   or never with FAKE_BUNNY_ENCODE=manual. Tests drive it through the control API:
 *   POST /__fake/bunny/videos/<guid>/encode | /fail | /hold | /tus-head-404[?count=n], GET /__fake/bunny/videos.
 * - Bunny CDN (FAKE_CDN_HOST): HLS (the player fixtures: landscape, or the short one for vertical
 *   videos), thumbnail.jpg / thumbnail_N.jpg / preview.webp, play_<res>p.mp4, original.
 * - Bunny Storage (storage.bunnycdn.com) + the image host (images.alummahnow.net): PUT stores, GET serves.
 * - Resend (api.resend.com): emails are kept, never sent: GET /__fake/resend/emails.
 * - Google and YouTube (Move from YouTube): fake-google.ts.
 * - Cloudflare API (api.cloudflare.com): only the read calls of the transcode troubleshooting panel
 *   (admin-api lib/media-troubleshoot/cloudflare.ts) and the checks of Platform settings → Credentials
 *   (admin-api lib/platform-credentials.ts: token verify, account and zone analytics, cache purge),
 *   and only with a FAKE_CF_TOKEN_PREFIX token; any other token or call is refused. A credentials
 *   token says what it lacks in its name: -noacct, -nozone, -nopurge, or -expired. A token with
 *   -manager in its name is a token manager (API Tokens Edit and Secrets Store Edit; -nostore drops
 *   the latter): it lists permission groups, mints tokens (full permissions, value
 *   FAKE_CF_TOKEN_PREFIX + minted-<n>-…), reads and deletes them, and writes the Secrets Store, whose
 *   writes land in the stack's own Secrets Store (the Workers read them). GET /__fake/cloudflare/tokens
 *   lists the minted and deleted tokens (ids and names, never values); PUT /__fake/cloudflare/secret
 *   { name, value } sets a stack Secrets Store secret back (specs restore what they rotated). PUT /__fake/cloudflare { logVideo } names the video its log lines
 *   mention, DELETE /__fake/cloudflare forgets it.
 *   Also the Analytics Engine SQL API of the Web vitals and
 *   Abuse panels (admin-api lib/analytics-engine.ts): empty datasets by default; PUT
 *   /__fake/cloudflare/analytics { mode } makes it refuse the token (auth) or throttle (rate_limited).
 * - DeepL (api.deepl.com, api-free.deepl.com): /v2/usage and /v2/translate for the Caption settings
 *   DeepL key (AUN-CAPTIONS DEEPL-KEY). A key containing FAKE_DEEPL_REFUSED is refused (403), one
 *   containing FAKE_DEEPL_QUOTA has its characters used up; any other key is accepted with
 *   FAKE_DEEPL_USAGE. A Free key (':fx') on the Pro host, or a Pro key on the Free host, is refused,
 *   as DeepL does. Nothing is ever sent to DeepL.
 * - Webhook receiver (FAKE_WEBHOOK_HOST): status page webhook deliveries are kept and answered 200
 *   (a path containing /fail-<status>/ answers that status): GET /__fake/webhooks.
 * - An invented advertiser's website (FAKE_ADVERTISER_HOST), and the DNS over HTTPS lookup of its name (cloudflare-dns.com):
 *   api-videos follows an ad's link before it is saved. Any other name does not exist.
 *
 * State is in memory and dies with the stack, like every other piece of local state.
 */
import { fakeReleaseNotes } from './fake-release-notes.ts';
import { registerSocialFakes, socialControl } from './fake-social.ts';
import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { FAKES } from './outbound.ts';
import { IDLE_CONNECTION_MS, LOCAL_SECRETS, PORTS, ROOT, url as stackUrl } from './stack.ts';
import { googleAccounts, googleControl, googleOAuth, youtubeApi, ytimg } from './fake-google.ts';

/** The CDN hostname api-videos signs and the browser loads (Playwright routes it to the fake CDN). */
export const FAKE_CDN_HOST = 'vz-local-stack.b-cdn.net';
export const IMAGE_HOST = 'images.alummahnow.net';

const PLAYER_FIXTURES = join(ROOT, 'apps/web/e2e/player/fixtures');
const PORTRAIT_CLIP = join(ROOT, 'apps/web/e2e/test-fixtures/e2e-sample-vertical.mp4');
const THUMBNAIL = join(ROOT, 'apps/web/e2e/test-fixtures/e2e-thumbnail.jpg');
const SAMPLE_MP4 = join(ROOT, 'apps/web/e2e/test-fixtures/e2e-sample.mp4');
const ENCODE_MODE = process.env.FAKE_BUNNY_ENCODE === 'manual' ? 'manual' : 'auto';
const ENCODE_MS = Number(process.env.FAKE_BUNNY_ENCODE_MS ?? 2000);

interface FakeVideo {
  guid: string;
  title: string;
  collectionId: string;
  /** Bunny status: 0 created, 1 uploaded, 2 processing, 3 transcoding, 4 finished, 5 error, 6 upload failed */
  status: number;
  encodeProgress: number;
  length: number;
  width: number;
  height: number;
  storageSize: number;
  availableResolutions: string | null;
  thumbnailFileName: string | null;
  dateUploaded: string;
  hold: boolean;
  bytes: Buffer;
}
interface FakeUpload {
  id: string;
  guid: string;
  length: number;
  offset: number;
  chunks: Buffer[];
}

export const bunny = {
  videos: new Map<string, FakeVideo>(),
  uploads: new Map<string, FakeUpload>(),
  /** Per video guid: how many more TUS HEADs answer 404 although the upload is there (a Bunny blip) */
  headMisses: new Map<string, number>(),
};
export const storage = new Map<string, { body: Buffer; type: string }>();
export const emails: unknown[] = [];
/** Status page webhooks (apps/admin-api lib/status-notify.ts) registered at https://<this host>/… */
export const FAKE_WEBHOOK_HOST = 'webhooks.local-stack.test';
export const webhookRequests: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];

async function webhookReceiver(request: Request, url: URL): Promise<Response> {
  webhookRequests.push({ url: url.toString(), method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() });
  const fail = /\/fail-(\d{3})(\/|$)/.exec(url.pathname);
  return new Response(fail ? 'failing on purpose' : 'ok', { status: fail ? Number(fail[1]) : 200 });
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Duration (s) and the first video track's size from an MP4's mvhd/tkhd boxes; zeros when unreadable. */
export function probeMp4(buf: Buffer): { length: number; width: number; height: number } {
  let length = 0;
  let width = 0;
  let height = 0;
  const mvhd = buf.indexOf('mvhd');
  if (mvhd > 4) {
    const v = buf[mvhd + 4];
    const timescale = v === 1 ? buf.readUInt32BE(mvhd + 24) : buf.readUInt32BE(mvhd + 16);
    const duration = v === 1 ? Number(buf.readBigUInt64BE(mvhd + 28)) : buf.readUInt32BE(mvhd + 20);
    if (timescale) length = Math.round(duration / timescale);
  }
  for (let at = buf.indexOf('tkhd'); at > 4; at = buf.indexOf('tkhd', at + 4)) {
    const v = buf[at + 4];
    const base = at + 4 + (v === 1 ? 88 : 76);
    if (base + 8 > buf.length) break;
    const w = buf.readUInt32BE(base) >>> 16;
    const h = buf.readUInt32BE(base + 4) >>> 16;
    if (w && h) {
      width = w;
      height = h;
      break;
    }
  }
  return { length, width, height };
}

function newVideo(title: string, guid: string = crypto.randomUUID()): FakeVideo {
  const video: FakeVideo = {
    guid, title, collectionId: '', status: 0, encodeProgress: 0, length: 0, width: 0, height: 0, storageSize: 0,
    availableResolutions: null, thumbnailFileName: null, dateUploaded: new Date().toISOString(), hold: ENCODE_MODE === 'manual', bytes: Buffer.alloc(0),
  };
  bunny.videos.set(guid, video);
  return video;
}

export function encode(video: FakeVideo): void {
  const probe = probeMp4(video.bytes);
  Object.assign(video, {
    status: 4,
    encodeProgress: 100,
    // What the CDN serves is the player's HLS fixture (landscape 90 s, vertical 12 s): report its length
    length: (probe.height || 720) > (probe.width || 1280) ? 12 : 90,
    width: probe.width || 1280,
    height: probe.height || 720,
    availableResolutions: (probe.height || 720) > (probe.width || 1280) ? '240p,360p,480p,720p' : '240p,360p,720p',
    thumbnailFileName: 'thumbnail.jpg',
  });
}

function uploaded(video: FakeVideo, bytes: Buffer): void {
  video.bytes = bytes;
  video.storageSize = bytes.length;
  video.status = 2;
  if (!video.hold) setTimeout(() => video.status !== 4 && video.status !== 5 && encode(video), ENCODE_MS).unref();
}

const publicVideo = ({ bytes: _b, hold: _h, ...video }: FakeVideo) => ({ videoLibraryId: 424242, views: 0, isPublic: false, ...video });

async function bunnyStream(request: Request, url: URL): Promise<Response> {
  const parts = url.pathname.split('/').filter(Boolean);
  // TUS: /tusupload[/<id>]
  if (parts[0] === 'tusupload') {
    const headers = { 'Tus-Resumable': '1.0.0' };
    if (request.method === 'POST' && parts.length === 1) {
      const guid = request.headers.get('VideoId') ?? '';
      const video = bunny.videos.get(guid) ?? newVideo('', guid);
      const upload: FakeUpload = { id: crypto.randomUUID(), guid: video.guid, length: Number(request.headers.get('Upload-Length') ?? 0), offset: 0, chunks: [] };
      bunny.uploads.set(upload.id, upload);
      video.status = 0;
      return new Response(null, { status: 201, headers: { ...headers, Location: `/tusupload/${upload.id}`, 'Upload-Offset': '0' } });
    }
    const upload = bunny.uploads.get(parts[1] ?? '');
    if (!upload) return new Response('upload not found', { status: 404, headers });
    if (request.method === 'HEAD') {
      const misses = bunny.headMisses.get(upload.guid) ?? 0;
      if (misses > 0) {
        bunny.headMisses.set(upload.guid, misses - 1);
        return new Response(null, { status: 404, headers });
      }
      return new Response(null, { status: 200, headers: { ...headers, 'Upload-Offset': String(upload.offset), 'Upload-Length': String(upload.length), 'Cache-Control': 'no-store' } });
    }
    if (request.method === 'DELETE') {
      bunny.uploads.delete(upload.id);
      return new Response(null, { status: 204, headers });
    }
    if (request.method === 'PATCH') {
      if (Number(request.headers.get('Upload-Offset')) !== upload.offset) return new Response('offset mismatch', { status: 409, headers });
      const chunk = Buffer.from(await request.arrayBuffer());
      upload.chunks.push(chunk);
      upload.offset += chunk.length;
      if (upload.length && upload.offset >= upload.length) {
        const video = bunny.videos.get(upload.guid);
        if (video) uploaded(video, Buffer.concat(upload.chunks));
      }
      return new Response(null, { status: 204, headers: { ...headers, 'Upload-Offset': String(upload.offset) } });
    }
    return new Response('method not allowed', { status: 405, headers });
  }
  // Stream API: /library/<lib>/videos[/<id>[/<action>]] and /library/<lib>/statistics
  if (parts[0] !== 'library') return json({ message: 'not faked' }, 404);
  if (parts[2] === 'statistics') return json({ viewsChart: {}, watchTimeChart: {}, totalWatchTime: 0, engagementScore: 0 });
  if (parts[2] === 'collections') return json(request.method === 'GET' && !parts[3] ? { items: [], totalItems: 0, currentPage: 1, itemsPerPage: 100 } : { guid: parts[3] ?? crypto.randomUUID(), name: 'local', videoCount: 0 });
  if (parts[2] !== 'videos') return json({ message: 'not faked' }, 404);
  const id = parts[3];
  if (!id) {
    if (request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { title?: string; collectionId?: string };
      const video = newVideo(body.title ?? '');
      video.collectionId = body.collectionId ?? '';
      return json(publicVideo(video));
    }
    const items = [...bunny.videos.values()].map(publicVideo);
    return json({ items, totalItems: items.length, currentPage: 1, itemsPerPage: items.length || 1000 });
  }
  const video = bunny.videos.get(id);
  if (!video) return json({ success: false, message: 'Video not found', statusCode: 404 }, 404);
  const action = parts[4];
  if (action === 'thumbnail') {
    video.thumbnailFileName = 'thumbnail.jpg';
    return json({ success: true, statusCode: 200 });
  }
  if (action === 'reencode') {
    video.status = 3;
    if (!video.hold) setTimeout(() => encode(video), ENCODE_MS).unref();
    return json(publicVideo(video));
  }
  if (action === 'play' || action === 'heatmap' || action === 'statistics') return json({});
  switch (request.method) {
    case 'GET':
      return json(publicVideo(video));
    case 'POST': {
      const body = (await request.json().catch(() => ({}))) as { title?: string; collectionId?: string };
      if (body.title !== undefined) video.title = body.title;
      if (body.collectionId !== undefined) video.collectionId = body.collectionId;
      return json({ success: true, message: 'OK', statusCode: 200 });
    }
    case 'PUT':
      uploaded(video, Buffer.from(await request.arrayBuffer()));
      return json({ success: true, message: 'OK', statusCode: 200 });
    case 'DELETE':
      bunny.videos.delete(id);
      return json({ success: true, message: 'OK', statusCode: 200 });
    default:
      return json({ message: 'method not allowed' }, 405);
  }
}

const TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.vtt': 'text/vtt', '.json': 'application/json',
};

/** The Bunny CDN: /<guid>/<file>. Only encoded videos have media (404 before, like Bunny). */
const CORS = { 'access-control-allow-origin': '*' };

/** Path segments of a CDN URL without Bunny's path-form token (`/bcdn_token=…&expires=…&token_path=…/<guid>/…`). */
export function cdnPath(pathname: string): string[] {
  const parts = pathname.split('/').filter(Boolean);
  return parts[0]?.startsWith('bcdn_token=') ? parts.slice(1) : parts;
}

/** One `bytes=a-b` range of a body (206 with Content-Range), like Bunny's CDN; the R2 backfill copies in ranges. */
function ranged(body: Buffer, range: string | null | undefined, type: string, head: boolean): Response | null {
  const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
  if (!m) return null;
  const start = Number(m[1]);
  const end = Math.min(m[2] ? Number(m[2]) : body.length - 1, body.length - 1);
  if (start > end) return new Response(null, { status: 416, headers: { ...CORS, 'content-range': `bytes */${body.length}` } });
  const part = body.subarray(start, end + 1);
  return new Response(head ? null : part, { status: 206, headers: { ...CORS, 'content-type': type, 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': String(part.length), 'cache-control': 'no-store' } });
}

function cdn(method: string, pathname: string, range?: string | null): Response {
  const [guid, ...rest] = cdnPath(pathname);
  const file = rest.join('/');
  const video = bunny.videos.get(guid ?? '');
  const head = method === 'HEAD';
  // CORS on errors too: the player reads the status, not a CORS failure
  if (!video || video.status !== 4) return new Response(null, { status: 404, headers: CORS });
  const send = (body: Buffer | string, type: string) => new Response(head ? null : body, { status: 200, headers: { 'content-type': type, 'access-control-allow-origin': '*', 'cache-control': 'no-store' } });
  if (/^thumbnail(_\d+)?\.jpg$/.test(file) || file === 'preview.webp') return send(readFileSync(THUMBNAIL), 'image/jpeg');
  if (/^(play_\d+p\.mp4|original)$/.test(file)) return ranged(video.bytes, range, 'video/mp4', head) ?? send(video.bytes, 'video/mp4');
  const fixture = video.height > video.width ? 'short' : 'bright';
  const name = file === 'playlist.m3u8' ? 'master.m3u8' : file;
  const path = normalize(join(PLAYER_FIXTURES, fixture, name));
  if (!path.startsWith(join(PLAYER_FIXTURES, fixture)) || !existsSync(path)) return new Response(null, { status: 404, headers: CORS });
  return send(readFileSync(path), TYPES[extname(path)] ?? 'application/octet-stream');
}

/** Bunny Storage (PUT/DELETE by the API) and the image host (GET by everyone; typed by the file's extension, as Bunny does). */
async function images(request: Request, url: URL): Promise<Response> {
  // Storage: /<zone>/<path>; the image host serves the same file at /<path>
  // Repeated slashes collapsed: the API stores "<zone>//<file>" and links "/<file>"
  const path = (url.hostname === IMAGE_HOST ? url.pathname : url.pathname.replace(/^\/[^/]+/, '')).replace(/\/{2,}/g, '/');
  if (request.method === 'PUT') {
    storage.set(path, { body: Buffer.from(await request.arrayBuffer()), type: TYPES[extname(path).toLowerCase()] ?? request.headers.get('content-type') ?? 'application/octet-stream' });
    return json({ HttpCode: 201, Message: 'File uploaded.' }, 201);
  }
  if (request.method === 'DELETE') {
    storage.delete(path);
    return json({ HttpCode: 200, Message: 'File deleted successfully.' });
  }
  // Storage folder listing (GET /<zone>/<folder>/): the files directly in it, as Bunny's JSON (purges)
  if (url.hostname !== IMAGE_HOST && path.endsWith('/')) {
    const files = [...storage.keys()].filter((key) => key.startsWith(path) && key.length > path.length && !key.slice(path.length).includes('/'));
    if (!files.length) return new Response('not found', { status: 404 });
    return json(files.map((key) => ({ ObjectName: key.slice(path.length), IsDirectory: false, Length: storage.get(key)!.body.length })));
  }
  const hit = storage.get(path);
  if (!hit) return new Response('not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : hit.body, { status: 200, headers: { 'content-type': hit.type, 'access-control-allow-origin': '*' } });
}

/** Markers in a fake DeepL key (see the header). */
export const FAKE_DEEPL_REFUSED = 'e2erefused';
export const FAKE_DEEPL_QUOTA = 'e2equota';
export const FAKE_DEEPL_USAGE = { characterCount: 1234, freeLimit: 500_000, proLimit: 1_000_000 } as const;

function deepl(request: Request, url: URL): Response {
  const key = (request.headers.get('authorization') ?? '').replace(/^DeepL-Auth-Key\s+/, '');
  const free = key.endsWith(':fx');
  if (!key || key.includes(FAKE_DEEPL_REFUSED) || free !== (url.hostname === 'api-free.deepl.com')) return json({ message: 'Forbidden' }, 403);
  const limit = free ? FAKE_DEEPL_USAGE.freeLimit : FAKE_DEEPL_USAGE.proLimit;
  if (url.pathname === '/v2/usage' && request.method === 'GET') {
    return json({ character_count: key.includes(FAKE_DEEPL_QUOTA) ? limit : FAKE_DEEPL_USAGE.characterCount, character_limit: limit });
  }
  if (url.pathname === '/v2/translate' && request.method === 'POST') {
    if (key.includes(FAKE_DEEPL_QUOTA)) return json({ message: 'Quota exceeded' }, 456);
    return json({ translations: [] });
  }
  return json({ message: 'Not found (fake DeepL)' }, 404);
}

async function resend(request: Request): Promise<Response> {
  const body = await request.json().catch(() => ({}));
  const id = crypto.randomUUID();
  emails.push({ id, ...body });
  return json({ id });
}

/**
 * The R2 media pipeline (apps/media's transcoder Container and private edge are not in the stack):
 *
 *   POST /__fake/media/transcode/<videoId>[?outcome=fail]
 *     ─► reads the record's queued job (r2.jobId/rev/access) and checks the kept original exists
 *     ─► POSTs the job events a real transcode sends (started, then ready with the result, or a
 *        final failure) to api-videos /internal/media/events, and writes the rendition's objects
 *        (playlists, init, segments, thumb.jpg) into the stack media bucket for the R2 backfill's verify
 *   media.local-stack.test/pub/<id>/<rev>/<file> and /priv/<token>/<id>/<rev>/<file>
 *     ─► the player's HLS fixture for a rendition this fake made ready (404 otherwise); /priv/ needs a
 *        token-shaped segment (the real check is apps/media/src/edge.ts, unit tested there)
 *   POST /__fake/media/down | /up [?video=<id>]: the media host answers 503 (fallback specs), for that
 *     one video's renditions when `video` is given, so specs running beside it are not affected
 */
export const FAKE_MEDIA_HOST = 'media.local-stack.test';
const VIDEOS_BUCKET = 'videos';
const ORIGINALS_BUCKET = 'al-ummah-now-media-originals';
export const fakeMedia = { renditions: new Map<string, { rev: string; access: string; choices?: Map<string, Buffer> }>(), down: false, downVideos: new Set<string>() };

const MEDIA_BUCKETS: Record<string, string> = { pub: 'al-ummah-now-media', priv: 'al-ummah-now-media-private' };

/**
 * The objects a real transcode leaves in the media bucket (`<access>/<id>/<rev>/`): master, one playlist
 * per rung, init + segments, thumb.jpg. Small placeholder bodies (the player is served the HLS fixture by
 * mediaHost); what matters is that the R2 backfill's verify step finds every key the playlists name.
 */
async function writeRenditions(videoId: string, access: string, rev: string, choices?: Map<string, Buffer>): Promise<void> {
  const bucket = MEDIA_BUCKETS[access];
  if (!bucket || !stackR2) return;
  const prefix = `${access}/${videoId}/${rev}/`;
  const rungs = ['360p', '720p'];
  const put = (key: string, body: string) => stackR2!(bucket, `${prefix}${key}`, 'PUT', body);
  await put('master.m3u8', ['#EXTM3U', ...rungs.flatMap((r) => [`#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=${r === '360p' ? '640x360' : '1280x720'}`, `${r}/index.m3u8`])].join('\n'));
  for (const r of rungs) {
    const segments = Array.from({ length: 9 }, (_, i) => `seg_${String(i + 1).padStart(5, '0')}.m4s`);
    await put(`${r}/index.m3u8`, ['#EXTM3U', '#EXT-X-MAP:URI="init.mp4"', ...segments.flatMap((s) => ['#EXTINF:10.0,', s]), '#EXT-X-ENDLIST'].join('\n'));
    await put(`${r}/init.mp4`, 'init');
    for (const seg of segments) await put(`${r}/${seg}`, 'segment');
  }
  await put('thumb.jpg', 'jpeg');
  for (const file of choices?.keys() ?? []) await put(file, 'jpeg');
  await put('video.mp4', 'mp4');
}

export async function fakeTranscode(videoId: string, outcome: string): Promise<Response> {
  if (!stackR2) return json({ error: 'R2 is available once the stack is up' }, 405);
  const stored = await stackR2(VIDEOS_BUCKET, videoId, 'GET');
  if (stored.status !== 200 || !stored.body) return json({ error: 'no such video' }, 404);
  const r2 = (JSON.parse(stored.body) as { r2?: { jobId?: string; rev?: string; access?: string; status?: string } }).r2;
  if (!r2?.jobId || !r2.rev || !r2.access) return json({ error: 'no transcode queued for this video' }, 409);
  const original = JSON.parse((await stackR2(ORIGINALS_BUCKET, '', 'LIST', JSON.stringify({ prefix: `src/${videoId}/` }))).body ?? '{}') as { keys?: string[] };
  if (!original.keys?.length) return json({ error: 'the original was not kept' }, 409);
  const send = async (event: Record<string, unknown>) => {
    const res = await fetch(`${stackUrl('api-videos')}/internal/media/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': LOCAL_SECRETS.INTERNAL_API_KEY },
      body: JSON.stringify({ videoId, jobId: r2.jobId, attempt: 1, at: new Date().toISOString(), ...event }),
    });
    if (!res.ok) throw new Error(`job event ${event.type}: HTTP ${res.status} ${await res.text()}`);
  };
  await send({ type: 'started' });
  if (outcome === 'fail') {
    await send({ type: 'failed', final: true, error: 'fake transcode failed' });
    return json({ videoId, outcome: 'failed' });
  }
  const portrait = outcome === 'portrait-choices';
  const choices = portrait ? new Map(Array.from({ length: 5 }, (_, i) => {
    const jpeg = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(i * 0.7 + 0.3), '-i', PORTRAIT_CLIP,
      '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { timeout: 3000 });
    return [`choice_${i + 1}.jpg`, jpeg] as const;
  })) : undefined;
  await writeRenditions(videoId, r2.access, r2.rev, choices);
  fakeMedia.renditions.set(videoId, { rev: r2.rev, access: r2.access, choices });
  // The ordinary fake serves the landscape fixture. The picker fixture serves portrait HLS and stills.
  await send({
    type: 'ready',
    containerSeconds: 1,
    result: {
      rungs: [
        { name: '360p', width: 640, height: 360, maxrate: 800000, bytes: 1, segments: 9 },
        { name: '720p', width: 1280, height: 720, maxrate: 2500000, bytes: 1, segments: 9 },
      ],
      objects: 20,
      bytes: 2,
      durationSeconds: portrait ? 4 : 90,
      source: { width: portrait ? 240 : 1280, height: portrait ? 426 : 720, durationSeconds: portrait ? 4 : 90, bytes: 1, hasAudio: true },
      timings: { downloadMs: 1, transcodeMs: 1, uploadMs: 1, totalMs: 3 },
      thumbnail: 'thumb.jpg',
      ...(choices ? { thumbnailChoices: [...choices.keys()] } : {}),
      mp4: { file: 'video.mp4', rung: '360p', width: 640, height: 360, bytes: readFileSync(SAMPLE_MP4).length },
    },
  });
  return json({ videoId, outcome: 'ready', rev: r2.rev, access: r2.access });
}

function mediaHost(method: string, pathname: string, range?: string | null): Response {
  if (fakeMedia.down) return new Response('media host down (fake)', { status: 503, headers: CORS });
  const head = method === 'HEAD';
  if (pathname === '/pub/_health/probe.txt') return new Response(head ? null : 'ok', { status: 200, headers: CORS });
  const parts = pathname.split('/').filter(Boolean);
  const scope = parts.shift();
  if (scope === 'priv' && !/^f?\d{10}\.[A-Za-z0-9_-]{32}$/.test(parts.shift() ?? '')) return new Response('Link expired', { status: 403, headers: CORS });
  const [videoId, rev, ...rest] = parts;
  if (videoId && fakeMedia.downVideos.has(videoId)) return new Response('media host down for this video (fake)', { status: 503, headers: CORS });
  const rendition = fakeMedia.renditions.get(videoId ?? '');
  if ((scope !== 'pub' && scope !== 'priv') || !rendition || rendition.rev !== rev || rendition.access !== scope) return new Response(null, { status: 404, headers: CORS });
  const file = rest.join('/');
  const send = (body: Buffer, type: string) =>
    new Response(head ? null : body, {
      status: 200,
      headers: { 'content-type': type, 'content-length': String(body.length), 'accept-ranges': 'bytes', 'access-control-allow-origin': '*', 'cache-control': 'no-store' },
    });
  const choice = rendition.choices?.get(file);
  if (choice) return send(choice, 'image/jpeg');
  if (file === 'thumb.jpg') return send(rendition.choices?.get('choice_1.jpg') ?? readFileSync(THUMBNAIL), 'image/jpeg');
  if (file === 'video.mp4') {
    const mp4 = readFileSync(SAMPLE_MP4);
    return ranged(mp4, range, 'video/mp4', head) ?? send(mp4, 'video/mp4');
  }
  const fixture = join(PLAYER_FIXTURES, rendition.choices ? 'short' : 'bright');
  const path = normalize(join(fixture, file));
  if (!path.startsWith(fixture) || !existsSync(path)) return new Response(null, { status: 404, headers: CORS });
  return send(readFileSync(path), TYPES[extname(path)] ?? 'application/octet-stream');
}

/** Tokens the fake Cloudflare API accepts (the transcode troubleshooting E2E sets one in the admin). */
export const FAKE_CF_TOKEN_PREFIX = 'e2e-fake-cloudflare-token-';
const CF_APPLICATION_ID = 'fake-transcoder-app';
export const ANALYTICS_MODES = ['empty', 'auth', 'rate_limited'] as const;
export const fakeCloudflare = { logVideo: null as string | null, analytics: 'empty' as (typeof ANALYTICS_MODES)[number] };

/** Analytics Engine SQL API: the body is the SQL text, the answer the SQL API's JSON or its v4 errors */
function analyticsEngineSql(): Response {
  if (fakeCloudflare.analytics === 'auth') return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null }, 401);
  if (fakeCloudflare.analytics === 'rate_limited') {
    return json({ success: false, errors: [{ code: 10429, message: 'Rate limited. Please wait and consider throttling your request speed' }], messages: [], result: null }, 429);
  }
  return json({ meta: [], data: [], rows: 0 });
}

/** Minted tokens (by id) and the deleted ones; values never leave the fake except to their caller. */
const cfTokens = new Map<string, { name: string; value: string }>();
const cfDeleted = new Set<string>();
let cfMinted = 0;
const PERMISSION_GROUPS = [
  { id: 'pg-account-analytics', name: 'Account Analytics Read', scopes: ['com.cloudflare.api.account'] },
  { id: 'pg-zone-analytics', name: 'Analytics Read', scopes: ['com.cloudflare.api.account.zone'] },
  { id: 'pg-cache-purge', name: 'Cache Purge', scopes: ['com.cloudflare.api.account.zone'] },
  { id: 'pg-tokens-write', name: 'API Tokens Write', scopes: ['com.cloudflare.api.account'] },
];
/** A fake token's id: the minted one's, else derived from its value (same token, same id). */
function cfTokenId(token: string): string | null {
  for (const [id, t] of cfTokens) if (t.value === token) return cfDeleted.has(id) ? null : id;
  return `hand-${token.slice(FAKE_CF_TOKEN_PREFIX.length).replace(/[^A-Za-z0-9]/g, '').slice(0, 24)}`;
}

/**
 * The QA names the stack's admin-api reads (ENVIRONMENT qa): one transcoder application with
 * 2 instances at most and one running, the transcode queue with 2 waiting and an empty DLQ, a media
 * Worker warning and the container's start crash (the 2026-11-15 incident) naming logVideo.
 */
async function cloudflareApi(request: Request, url: URL): Promise<Response> {
  const ok = (result: unknown) => json({ success: true, errors: [], messages: [], result });
  const authorization = request.headers.get('authorization') ?? '';
  // Analytics Engine SQL takes the shared local media token, or a Platform settings replacement that has account analytics.
  if (/^(\/client\/v4)?\/accounts\/[^/]+\/analytics_engine\/sql$/.test(url.pathname) && request.method === 'POST') {
    const replaced = authorization.startsWith(`Bearer ${FAKE_CF_TOKEN_PREFIX}`) && !/-(noacct|expired)/.test(authorization);
    if (authorization !== `Bearer ${LOCAL_SECRETS['media-cdn-api-token']}` && !replaced) {
      return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }], messages: [], result: null }, 401);
    }
    return analyticsEngineSql();
  }
  if (!authorization.startsWith(`Bearer ${FAKE_CF_TOKEN_PREFIX}`)) {
    // The stack caches nothing, so media erasure can purge with its default stack token.
    if (request.method === 'POST' && /^\/client\/v4\/zones\/[^/]+\/purge_cache$/.test(url.pathname)) return ok({ id: 'fake-purge' });
    return json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403);
  }
  const path = url.pathname.replace(/^\/client\/v4/, '');
  type CfBody = { query?: string; variables?: { q?: string }; parameters?: { filters?: { key?: string; value?: string }[] }; name?: unknown; value?: string };
  const body: CfBody = request.method === 'POST' || request.method === 'PATCH' ? ((await request.json().catch(() => ({}))) as CfBody) : {};
  const token = (request.headers.get('authorization') ?? '').slice('Bearer '.length);
  const lacks = (what: string) => token.includes(`-${what}`);
  const tokenId = cfTokenId(token);
  if (!tokenId) return json({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }, 401);
  const manager = token.includes('-manager');
  const refused = () => json({ success: false, errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }] }, 403);
  if (/^(\/user|\/accounts\/[^/]+)\/tokens\/verify$/.test(path)) return ok({ id: tokenId, status: lacks('expired') ? 'expired' : 'active' });
  const tokensPath = /^(?:\/user|\/accounts\/[^/]+)\/tokens(?:\/([^/]+))?$/.exec(path);
  if (tokensPath) {
    const [, sub] = tokensPath;
    if (!manager) return refused();
    if (sub === 'permission_groups') return ok(PERMISSION_GROUPS);
    if (!sub && request.method === 'POST') {
      const id = `minted-${++cfMinted}`;
      const value = `${FAKE_CF_TOKEN_PREFIX}minted-${cfMinted}-full-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
      cfTokens.set(id, { name: String(body.name ?? ''), value });
      return ok({ id, value, name: cfTokens.get(id)!.name });
    }
    if (sub && request.method === 'DELETE') {
      cfDeleted.add(sub);
      return ok({ id: sub });
    }
    if (sub && request.method === 'GET') {
      if (sub === tokenId) {
        const groups = [{ name: 'API Tokens Write' }, ...(lacks('nostore') ? [] : [{ name: 'Account Secrets Store Write' }])];
        return ok({ id: sub, name: 'hand-made token manager', policies: [{ effect: 'allow', permission_groups: groups, resources: {} }] });
      }
      const minted = cfTokens.get(sub);
      return ok({ id: sub, name: minted ? minted.name : 'hand-made token', policies: [] });
    }
  }
  const store = /^\/accounts\/[^/]+\/secrets_store\/stores\/[^/]+\/secrets(?:\/([^/?]+))?$/.exec(path);
  if (store) {
    if (!manager || lacks('nostore')) return refused();
    const [, secretId] = store;
    if (request.method === 'GET') {
      const name = url.searchParams.get('search') ?? '';
      return ok(name ? [{ id: `sec-${name}`, name }] : []);
    }
    const value = request.method === 'POST' ? (body as unknown as { name: string; value: string }[])[0] : (body as { value?: string });
    const name = request.method === 'POST' ? (value as { name: string }).name : decodeURIComponent((secretId ?? '').replace(/^sec-/, ''));
    if (!hooks.secret) return json({ success: false, errors: [{ message: 'no stack secrets hook' }] }, 500);
    await hooks.secret(name, String(value?.value ?? ''));
    return ok({ id: `sec-${name}`, name });
  }
  if (/^\/zones\/[^/]+\/purge_cache$/.test(path)) {
    return lacks('nopurge') ? json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403) : ok({ id: 'fake-purge' });
  }
  if (/^\/accounts\/[^/]+\/containers\/applications$/.test(path)) {
    return ok([{ id: CF_APPLICATION_ID, name: 'al-ummah-now-media-qa-transcoder', max_instances: 2, health: { instances: { active: 1, healthy: 1, failed: 0 } } }]);
  }
  if (path.endsWith(`/containers/applications/${CF_APPLICATION_ID}/instances`)) {
    return ok([{ id: 'fake-instance-1', state: 'running', location: 'local' }]);
  }
  if (/^\/accounts\/[^/]+\/queues$/.test(path)) {
    return ok([{ queue_name: 'al-ummah-now-transcode-qa', queue_id: 'fake-queue' }, { queue_name: 'al-ummah-now-transcode-dlq-qa', queue_id: 'fake-dlq' }]);
  }
  if (path === '/graphql') {
    const query = String(body.query ?? '');
    const denied = { data: null, errors: [{ message: 'not authorized for that account' }] };
    if (query.includes('r2StorageAdaptiveGroups')) return json(lacks('noacct') ? denied : { data: { viewer: { accounts: [{ r2StorageAdaptiveGroups: [] }] } }, errors: null });
    if (query.includes('httpRequestsAdaptiveGroups')) return json(lacks('nozone') ? denied : { data: { viewer: { zones: [{ httpRequestsAdaptiveGroups: [] }] } }, errors: null });
    if (query.includes('workersInvocationsAdaptive')) return json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 1 } }] }] } }, errors: null });
    const messages = body.variables?.q === 'fake-queue' ? 2 : 0;
    return json({ data: { viewer: { accounts: [{ queueBacklogAdaptiveGroups: [{ dimensions: { datetimeMinute: new Date().toISOString() }, avg: { messages } }] }] } }, errors: null });
  }
  if (/^\/accounts\/[^/]+\/workers\/observability\/telemetry\/query$/.test(path)) {
    const filter = body.parameters?.filters?.[0] ?? {};
    const video = fakeCloudflare.logVideo ?? 'no-video-set';
    const now = Date.now();
    const events =
      filter.key === '$workers.scriptName' && filter.value === 'al-ummah-now-media-qa'
        ? [{ timestamp: now - 60_000, $metadata: { level: 'warn', message: 'transcode start failed, retrying' }, source: { videoId: video, attempt: 3, delaySeconds: 120, error: 'container start failed' } }]
        : filter.key === '$container.applicationId' && filter.value === CF_APPLICATION_ID
          ? [{ timestamp: now - 30_000, source: `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/review.mjs' imported from /app/transcode.mjs (video ${video})`, $container: { instanceId: 'fake-instance-1', exitCode: 1 } }]
          : [];
    return ok({ events: { events } });
  }
  return json({ success: false, errors: [{ code: 7003, message: 'No route for that URI (fake)' }] }, 404);
}

/** Registers the fakes with the outbound router. */
/** An invented advertiser of the ads specs; the address is a public one, and nothing ever connects to it. */
export const FAKE_ADVERTISER_HOST = 'dalw.example';
function dnsOverHttps(_request: Request, url: URL): Response {
  const known = url.searchParams.get('name') === FAKE_ADVERTISER_HOST;
  return json({ Status: known ? 0 : 3, Answer: known && url.searchParams.get('type') === 'A' ? [{ name: FAKE_ADVERTISER_HOST, type: 1, TTL: 60, data: '93.184.215.14' }] : [] });
}

export function registerFakes(): void {
  FAKES.set('cloudflare-dns.com', dnsOverHttps);
  FAKES.set(FAKE_ADVERTISER_HOST, () => new Response('<!doctype html><title>Dalw</title>', { headers: { 'content-type': 'text/html' } }));
  FAKES.set('video.bunnycdn.com', bunnyStream);
  FAKES.set(FAKE_CDN_HOST, (request, url) => cdn(request.method, url.pathname, request.headers.get('range')));
  FAKES.set('storage.bunnycdn.com', images);
  FAKES.set('.storage.bunnycdn.com', images);
  FAKES.set(IMAGE_HOST, images);
  FAKES.set('api.resend.com', resend);
  FAKES.set('api.deepl.com', deepl);
  FAKES.set('api-free.deepl.com', deepl);
  FAKES.set('api.cloudflare.com', cloudflareApi);
  FAKES.set(FAKE_WEBHOOK_HOST, webhookReceiver);
  FAKES.set(FAKE_MEDIA_HOST, (request, url) => mediaHost(request.method, url.pathname, request.headers.get('range')));
  // Move from YouTube: Google's consent, tokens, the YouTube Data API and thumbnails (fake-google.ts)
  FAKES.set('accounts.google.com', googleAccounts);
  FAKES.set('oauth2.googleapis.com', googleOAuth);
  FAKES.set('www.googleapis.com', youtubeApi);
  FAKES.set('youtube.googleapis.com', youtubeApi);
  FAKES.set('i.ytimg.com', ytimg);
  FAKES.set('github.com', fakeReleaseNotes);
  registerSocialFakes(FAKES);
}


/** SQL against a stack database by its database_name (boot.ts sets it once Miniflare is up). */
export type StackSql = (database: string, sql: string) => Promise<unknown[]>;
let stackSql: StackSql | undefined;
export function setStackSql(fn: StackSql): void {
  stackSql = fn;
}

/** One object of a stack R2 bucket by its bucket_name (boot.ts sets it once Miniflare is up). */
export type StackR2 = (bucket: string, key: string, method: string, body?: string) => Promise<{ status: number; body?: string }>;
export class StackR2BadRequest extends Error {}

let stackR2: StackR2 | undefined;
export function setStackR2(fn: StackR2): void {
  stackR2 = fn;
}

/** Leftover scan and scheduled-handler trigger (boot.ts sets them once Miniflare is up). */
export interface StackHooks {
  leftovers?: (marker: string, userIds: string[], limit?: number) => Promise<unknown>;
  /** Sends one message through a worker's queue producer binding (teardowns re-run a queued step). */
  queue?: (app: string, binding: string, body: unknown) => Promise<void>;
  scheduled?: (app: string, cron: string, time: Date) => Promise<unknown>;
  /** Deletes one key of a stack KV namespace by its binding (teardowns remove a run's sign-up residue). */
  kvDelete?: (binding: string, key: string) => Promise<void>;
  /** Reads (null: none) or writes one key of a stack KV namespace (a spec seeds a document no route writes). */
  kvGet?: (binding: string, key: string) => Promise<string | null>;
  kvPut?: (binding: string, key: string, value: string) => Promise<void>;
  /** Sets a stack Secrets Store secret by its name (the fake Cloudflare API's Secrets Store writes). */
  secret?: (name: string, value: string) => Promise<void>;
}
const hooks: StackHooks = {};
export function setStackHooks(next: StackHooks): void {
  Object.assign(hooks, next);
}

/** Fake-side state that may hold a run's data (scanned by the leftover check). */
export function fakeStateContaining(needles: string[]): { store: string; location: string; sample: string }[] {
  const hits: { store: string; location: string; sample: string }[] = [];
  for (const video of bunny.videos.values()) {
    if (needles.some((n) => video.title.includes(n))) hits.push({ store: 'fake-bunny', location: video.guid, sample: video.title.slice(0, 160) });
  }
  for (const key of storage.keys()) if (needles.some((n) => key.includes(n))) hits.push({ store: 'fake-images', location: key, sample: key });
  return hits;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function decodeR2Path(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch (cause) {
    throw new StackR2BadRequest('Malformed R2 path encoding', { cause });
  }
}

/**
 * Control API (loopback only):
 * - GET /__fake/bunny/videos[/<guid>], POST /__fake/bunny/videos/<guid>/encode|fail|hold|tus-head-404[?count=n]
 * - POST /__fake/media/transcode/<videoId>[?outcome=fail], POST /__fake/media/down | /up[?video=<id>] (the R2 media pipeline)
 * - GET /__fake/resend/emails
 * - PUT /__fake/cloudflare { logVideo } | DELETE /__fake/cloudflare: the video the fake Cloudflare log lines name
 * - PUT /__fake/cloudflare/analytics { mode: empty|auth|rate_limited } | DELETE (back to empty): the Analytics Engine SQL API's answer
 * - PUT | GET /__fake/images/<path>: seed or check one stored image (Bunny Storage)
 * - GET /__fake/google, POST /__fake/google/consent?mode=…|quota?on=1|reset (fake-google.ts)
 * - GET /__fake/social/posts[?network=] | /webhooks, POST /__fake/social/telegram/post | /fail?network=&status= (fake-social.ts)
 * - GET /__fake/webhooks (status page webhook deliveries received)
 * - POST /__stack/d1/<database name> with SQL as the body: { results } (seed, fast-path fixtures)
 * - GET | PUT | DELETE /__stack/r2/<bucket name>/<key>: one object (fixtures a spec seeds in R2)
 * - GET /__stack/r2/<bucket name>?prefix=<p>[&cursor=<c>]: { keys, cursor } (teardowns find what a run wrote)
 * - GET | PUT | DELETE /__stack/kv/<binding>/<key>: one KV key (run-teardown.ts removes an abandoned sign-up's code-sink
 *   entry; a spec seeds a document no route writes, and puts back what was there)
 * - GET /__stack/leftovers?marker=<run id>: every row, object, key or fake video that still holds the
 *   marker or the id of a run user (leftovers.ts)
 * - POST /__stack/queue/<app>/<binding> with a JSON message: sends it through that worker's queue
 *   producer (run-teardown.ts re-runs the erasure's last step for the run's users)
 * - POST /__stack/scheduled/<app>?cron=<expr>[&time=<ISO>]: runs that worker's scheduled handler now,
 *   with that scheduled time (default now; e.g. the top of an hour for hourly-tick work), for purges
 *   the APIs only queue for the cron
 */
async function control(req: IncomingMessage, url: URL): Promise<Response> {
  if (url.pathname.startsWith('/__stack/d1/')) {
    if (req.method !== 'POST' || !stackSql) return json({ error: 'POST SQL once the stack is up' }, 405);
    try {
      return json({ results: await stackSql(decodeURIComponent(url.pathname.slice('/__stack/d1/'.length)), await readBody(req)) });
    } catch (error) {
      console.error('[local-stack] D1 control error:', error);
      return json({ error: 'D1 query failed' }, 400);
    }
  }
  if (url.pathname.startsWith('/__stack/r2/')) {
    const [bucketPath, ...rest] = url.pathname.slice('/__stack/r2/'.length).split('/');
    const method = req.method ?? '';
    if (!stackR2) return json({ error: 'R2 is available once the stack is up' }, 405);
    try {
      const bucket = decodeR2Path(bucketPath);
      const key = decodeR2Path(rest.join('/'));
      if (!bucket || (!key && method !== 'GET') || !['GET', 'PUT', 'DELETE'].includes(method)) {
        throw new StackR2BadRequest('GET, PUT or DELETE /__stack/r2/<bucket>/<key>');
      }
      const out = key
        ? await stackR2(bucket, key, method, method === 'PUT' ? await readBody(req) : undefined)
        : await stackR2(bucket, '', 'LIST', JSON.stringify({ prefix: url.searchParams.get('prefix') ?? '', cursor: url.searchParams.get('cursor') ?? undefined }));
      return out.body === undefined ? json({}, out.status) : new Response(out.body, { status: out.status, headers: { 'content-type': 'application/json' } });
    } catch (error) {
      const isBadRequest = error instanceof StackR2BadRequest;
      const status = isBadRequest ? 400 : 500;
      console.error(`[local-stack] R2 ${method} ${url.pathname} -> HTTP ${status}`, error);
      return json({ error: isBadRequest ? 'Invalid R2 control request' : 'R2 operation failed' }, status);
    }
  }
  if (url.pathname.startsWith('/__stack/kv/')) {
    const [binding, ...rest] = url.pathname.slice('/__stack/kv/'.length).split('/');
    const key = decodeURIComponent(rest.join('/'));
    if (!['GET', 'PUT', 'DELETE'].includes(req.method ?? '') || !hooks.kvDelete || !hooks.kvGet || !hooks.kvPut || !binding || !key) return json({ error: 'GET, PUT or DELETE /__stack/kv/<binding>/<key> once the stack is up' }, 405);
    try {
      if (req.method === 'GET') return json({ value: await hooks.kvGet(decodeURIComponent(binding), key) });
      if (req.method === 'PUT') {
        await hooks.kvPut(decodeURIComponent(binding), key, await readBody(req));
        return json({ stored: key });
      }
      await hooks.kvDelete(decodeURIComponent(binding), key);
      return json({ deleted: key });
    } catch (error) {
      console.error('[local-stack] KV control error:', error);
      return json({ error: 'KV control request failed' }, 400);
    }
  }
  if (url.pathname === '/__stack/leftovers') {
    const marker = url.searchParams.get('marker') ?? '';
    if (marker.length < 6 || !hooks.leftovers) return json({ error: 'marker (>= 6 characters) required, once the stack is up' }, 400);
    // ids= : run users' ids recorded during the run (their auth rows may already be deleted)
    const ids = (url.searchParams.get('ids') ?? '').split(',').map((id) => id.trim()).filter((id) => /^[A-Za-z0-9_:-]{6,128}$/.test(id));
    const limit = Number(url.searchParams.get('limit')) || undefined;
    try {
      return json(await hooks.leftovers(marker, ids, limit));
    } catch (error) {
      console.error('[local-stack] Leftovers scan error:', error);
      return json({ error: 'Leftovers scan failed' }, 500);
    }
  }
  if (url.pathname.startsWith('/__stack/queue/')) {
    const [app, binding] = url.pathname.slice('/__stack/queue/'.length).split('/').map(decodeURIComponent);
    if (req.method !== 'POST' || !hooks.queue || !app || !binding) return json({ error: 'POST /__stack/queue/<app>/<binding> once the stack is up' }, 405);
    try {
      await hooks.queue(app, binding, JSON.parse(await readBody(req)));
      return json({ sent: true });
    } catch (error) {
      console.error('[local-stack] Queue control error:', error);
      return json({ error: 'Queue control request failed' }, 400);
    }
  }
  if (url.pathname.startsWith('/__stack/scheduled/')) {
    if (req.method !== 'POST' || !hooks.scheduled) return json({ error: 'POST once the stack is up' }, 405);
    try {
      const time = new Date(url.searchParams.get('time') ?? Date.now());
      if (Number.isNaN(time.getTime())) return json({ error: 'time must be an ISO date' }, 400);
      return json(await hooks.scheduled(decodeURIComponent(url.pathname.slice('/__stack/scheduled/'.length)), url.searchParams.get('cron') ?? '* * * * *', time));
    } catch (error) {
      console.error('[local-stack] Scheduled control error:', error);
      return json({ error: 'Scheduled control request failed' }, 400);
    }
  }
  // A spec seeds or checks one stored image (PUT stores the body; GET answers 200 or 404)
  if (url.pathname.startsWith('/__fake/images/')) {
    const path = `/${decodeURIComponent(url.pathname.slice('/__fake/images/'.length))}`.replace(/\/{2,}/g, '/');
    if (req.method === 'PUT') {
      storage.set(path, { body: Buffer.from(await readBody(req)), type: req.headers['content-type'] ?? 'image/jpeg' });
      return json({ stored: path }, 201);
    }
    return storage.has(path) ? json({ path }) : json({ error: 'not stored' }, 404);
  }
  if (url.pathname.startsWith('/__fake/social/')) return socialControl(req.method ?? 'GET', url, () => readBody(req));
  const [, , kind, , guid, action] = url.pathname.split('/');
  if (kind === 'resend') return json(emails);
  if (kind === 'google') return googleControl(req.method, url);
  if (kind === 'cloudflare' && url.pathname === '/__fake/cloudflare/analytics') {
    if (req.method === 'DELETE') fakeCloudflare.analytics = 'empty';
    else if (req.method === 'PUT') {
      const { mode } = JSON.parse((await readBody(req)) || '{}') as { mode?: unknown };
      if (!(ANALYTICS_MODES as readonly unknown[]).includes(mode)) return json({ error: `mode must be one of ${ANALYTICS_MODES.join(', ')}` }, 400);
      fakeCloudflare.analytics = mode as (typeof ANALYTICS_MODES)[number];
    }
    return json({ mode: fakeCloudflare.analytics });
  }
  if (kind === 'cloudflare' && url.pathname.endsWith('/secret') && req.method === 'PUT') {
    const { name, value } = JSON.parse((await readBody(req)) || '{}') as { name?: unknown; value?: unknown };
    if (typeof name !== 'string' || typeof value !== 'string' || !hooks.secret) return json({ error: 'name and value are strings' }, 400);
    await hooks.secret(name, value);
    return json({ name });
  }
  if (kind === 'cloudflare' && url.pathname.endsWith('/tokens')) {
    return json({ minted: [...cfTokens.entries()].map(([id, t]) => ({ id, name: t.name, deleted: cfDeleted.has(id) })) });
  }
  if (kind === 'cloudflare') {
    if (req.method === 'DELETE') fakeCloudflare.logVideo = null;
    else if (req.method === 'PUT') {
      const { logVideo } = JSON.parse((await readBody(req)) || '{}') as { logVideo?: unknown };
      if (typeof logVideo !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(logVideo)) return json({ error: 'logVideo must be a video id' }, 400);
      fakeCloudflare.logVideo = logVideo;
    }
    return json({ logVideo: fakeCloudflare.logVideo });
  }
  if (kind === 'webhooks') return json(webhookRequests);
  if (kind === 'media') {
    const [, , , step, videoId] = url.pathname.split('/');
    if (req.method !== 'POST') return json({ error: 'POST /__fake/media/transcode/<videoId> | /down | /up' }, 405);
    if (step === 'down' || step === 'up') {
      const only = url.searchParams.get('video');
      if (only) {
        if (step === 'down') fakeMedia.downVideos.add(only);
        else fakeMedia.downVideos.delete(only);
        return json({ video: only, down: fakeMedia.downVideos.has(only) });
      }
      fakeMedia.down = step === 'down';
      return json({ down: fakeMedia.down });
    }
    if (step === 'transcode' && videoId) {
      try {
        return await fakeTranscode(decodeURIComponent(videoId), url.searchParams.get('outcome') ?? 'ready');
      } catch (error) {
        console.error('[local-stack] Transcode control error:', error);
        return json({ error: 'Transcode control request failed' }, 502);
      }
    }
    return json({ error: 'unknown media control path' }, 404);
  }
  if (kind !== 'bunny') return json({ error: 'unknown control path' }, 404);
  if (!guid) return json([...bunny.videos.values()].map(publicVideo));
  const video = bunny.videos.get(guid);
  if (!video) return json({ error: 'no such video' }, 404);
  if (req.method === 'POST' && action === 'encode') encode(video);
  else if (req.method === 'POST' && action === 'fail') Object.assign(video, { status: 5, hold: true });
  else if (req.method === 'POST' && action === 'hold') video.hold = true;
  // The next ?count= (default 1) TUS HEADs of this video's upload answer 404 while Bunny keeps its bytes
  else if (req.method === 'POST' && action === 'tus-head-404') bunny.headMisses.set(guid, Math.max(1, Number(url.searchParams.get('count') ?? 1)));
  return json(publicVideo(video));
}

export function createFakeCdnServer() {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    let response: Response;
    try {
      if (url.pathname.startsWith('/__fake/') || url.pathname.startsWith('/__stack/')) response = await control(req, url);
      // /images/<path> = the image host; anything else = the Bunny CDN
      else if (url.pathname.startsWith('/images/')) response = await images(new Request(`https://${IMAGE_HOST}${url.pathname.slice(7)}`, { method: req.method }), new URL(`https://${IMAGE_HOST}${url.pathname.slice(7)}`));
      else response = cdn(req.method ?? 'GET', url.pathname, req.headers.range);
    } catch (error) {
      console.error('[local-stack] Fake CDN server error:', error);
      response = json({ error: 'Internal server error' }, 500);
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  server.keepAliveTimeout = IDLE_CONNECTION_MS;
  server.headersTimeout = IDLE_CONNECTION_MS + 1000;
  return server;
}

/** The fake CDN + control API for the browser and the tests, on PORTS['fake-cdn']. */
export function startFakeCdn(): Promise<() => Promise<void>> {
  const server = createFakeCdnServer();
  return new Promise((resolve) => {
    server.listen(PORTS['fake-cdn'], '127.0.0.1', () => resolve(() => new Promise((done) => server.close(() => done()))));
  });
}
