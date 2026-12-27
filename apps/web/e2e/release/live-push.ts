/**
 * A stream that really starts, without an encoder: created and started through the API as Studio does,
 * then one segment and its playlist are pushed to the live edge as an encoder pushes them, which is what
 * puts a stream on air. Local stack only: its live host answers on the videos API's port, by Host header.
 */
import { request as httpRequest } from 'node:http';
import { expect } from '@playwright/test';
import { target } from './targets';
import { apiFetch, type WebUser } from './web-session';

const SEGMENT = Buffer.alloc(2048, 1);
const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function result<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  expect(res.ok, `${what}: HTTP ${res.status} ${text.slice(0, 300)}`).toBe(true);
  return (JSON.parse(text) as { result: T }).result;
}

/** PUT to the live edge under its own host name (fetch cannot set Host). */
function put(url: URL, body: Buffer | string): Promise<number> {
  const api = new URL(target().api);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: api.hostname, port: api.port, method: 'PUT', path: url.pathname, headers: { host: url.host, 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export async function createLiveStream(owner: WebUser, channelId: string, input: { title: string; isPrivate?: boolean; scheduledStartTime?: string }): Promise<string> {
  const res = await apiFetch(owner, '/api/live-streams', { method: 'POST', headers: { ...JSON_HEADERS, channelId }, body: JSON.stringify({ isPrivate: false, ...input }) });
  return (await result<{ stream: { id: string } }>(res, 'POST /api/live-streams')).stream.id;
}

/** On air as a Studio app's own camera goes: settings it can push to (our edge, HTTPS), started, then the first segments arrive. */
export async function goOnAir(owner: WebUser, streamId: string): Promise<void> {
  const { ingest } = await result<{ ingest: { protocol: string; url: string; streamKey: string } | null }>(
    await apiFetch(owner, `/api/live-streams/${streamId}/ingest?protocol=https-hls`),
    'GET ingest',
  );
  expect(ingest?.protocol, 'the stream is pushed to our own edge').toBe('https-hls');
  await result(await apiFetch(owner, `/api/live-streams/${streamId}/start`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }), 'POST start');
  const base = `${ingest!.url}/${ingest!.streamKey}`;
  expect(await put(new URL(`${base}/v0/init.mp4`), SEGMENT)).toBe(201);
  expect(await put(new URL(`${base}/v0/seg_0.m4s`), SEGMENT)).toBe(201);
  expect(await put(new URL(`${base}/master.m3u8`), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nv0/index.m3u8\n')).toBe(201);
  expect(await put(new URL(`${base}/v0/index.m3u8`), '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\nseg_0.m4s\n')).toBe(201);
  await expect
    .poll(async () => (await result<{ stream: { status: string } }>(await apiFetch(owner, `/api/live-streams/${streamId}`), 'GET stream')).stream.status, { message: 'the pushed stream never went live', timeout: 20000 })
    .toBe('live');
}

export async function endStream(owner: WebUser, streamId: string): Promise<void> {
  await result(await apiFetch(owner, `/api/live-streams/${streamId}/end`, { method: 'POST', headers: JSON_HEADERS, body: '{}' }), 'POST end');
}

export async function clearStream(owner: WebUser, streamId: string): Promise<void> {
  await apiFetch(owner, `/api/live-streams/${streamId}`, { method: 'DELETE' }).catch(() => undefined);
}
