/**
 * The player's record of a failed playlist request (owner 2026-12-20): status and text, the headers
 * the CDN exposes, up to 2 KB of body, timing; an opaque (CORS/network) failure says so instead of
 * inventing a status; the signed token never leaves the browser.
 */
import { captureOf, installManifestWatch, isManifestRequest, lastManifestFailure, noteManifestResponse, resetManifestWatch } from '../manifest-capture';

const T0 = Date.parse('2026-12-20T10:00:00Z');
const SIGNED = 'https://vz-215a1ffd-a5a.b-cdn.net/bcdn_token=SECRETSIG&expires=1797771600&token_path=%2Fv1%2F/v1/playlist.m3u8';
const env = { origin: 'https://videos.alummahnow.net', userAgent: 'Mozilla/5.0 Firefox/150.0' };

describe('captureOf', () => {
  it('records a 403 with headers, body, timing and the redacted URL', () => {
    const c = captureOf({
      uri: SIGNED, requestTime: T0, status: 403, statusText: 'Forbidden', responseType: '', responseText: 'x'.repeat(5000),
      getAllResponseHeaders: () => 'content-type: text/html\r\nserver: BunnyCDN-DE1\r\n',
    }, T0 + 250, env)!;
    expect(c.at).toBe('2026-12-20T10:00:00.000Z');
    expect(c.request).toMatchObject({ method: 'GET', refererOrigin: env.origin, origin: env.origin, userAgent: env.userAgent });
    expect(c.request.url).toBe('https://vz-215a1ffd-a5a.b-cdn.net/[signed, expires 2026-12-20T13:00:00.000Z, valid at request: yes]/v1/playlist.m3u8');
    expect(c.response).toMatchObject({ status: 403, statusText: 'Forbidden', timingMs: 250 });
    expect(c.response.headers).toEqual({ 'content-type': 'text/html', server: 'BunnyCDN-DE1' });
    expect(c.response.body).toHaveLength(2048);
    expect(JSON.stringify(c)).not.toContain('SECRETSIG');
  });

  it('no signed address or viewer IP in the headers or the body leaves the browser', () => {
    const c = captureOf({
      uri: SIGNED, requestTime: T0, status: 403, responseType: '', responseText: `Your IP: 203.0.113.9. ${SIGNED}`,
      getAllResponseHeaders: () => `location: ${SIGNED}\r\nset-cookie: s=1\r\n`,
    }, T0, env)!;
    expect(JSON.stringify(c)).not.toMatch(/SECRETSIG|203\.0\.113\.9|set-cookie/);
  });

  it('says opaque, with no status, when the browser hid the answer', () => {
    const c = captureOf({ uri: SIGNED, requestTime: T0, status: 0, getAllResponseHeaders: () => '' }, T0, env)!;
    expect(c.response.status).toBeNull();
    expect(c.response.opaque).toBe(true);
  });

  it('keeps nothing for a success and survives throwing getters', () => {
    expect(captureOf({ uri: SIGNED, status: 200 }, T0, env)).toBeNull();
    const c = captureOf({ uri: SIGNED, status: 404, getAllResponseHeaders: () => { throw new Error('x'); } }, T0, env)!;
    expect(c.response).toMatchObject({ status: 404, headers: {} });
  });
});

describe('the global watch', () => {
  beforeEach(() => resetManifestWatch());

  it('only manifests count; the latest failure under the source directory is returned', () => {
    expect(isManifestRequest({ requestType: 'segment', uri: 'https://x/v/seg1.ts' })).toBe(false);
    expect(isManifestRequest({ uri: 'https://x/v/video.m3u8?x=1' })).toBe(true);
    noteManifestResponse({ uri: 'https://x/v1/seg.ts', requestType: 'segment', status: 403 }, T0);
    expect(lastManifestFailure('https://x/v1/playlist.m3u8')).toBeNull();
    noteManifestResponse({ uri: 'https://x/v1/playlist.m3u8', requestType: 'hls-playlist', status: 403 }, T0);
    noteManifestResponse({ uri: 'https://x/v1/720p/video.m3u8', requestType: 'hls-playlist', status: 404 }, T0);
    expect(lastManifestFailure('https://x/v1/playlist.m3u8')?.response.status).toBe(404);
    expect(lastManifestFailure('https://x/v2/playlist.m3u8')).toBeNull();
  });

  it('installs one VHS response hook and feeds it', () => {
    const hooks: ((r: unknown) => void)[] = [];
    const vjs = { Vhs: { xhr: { onResponse: (cb: (r: never) => void) => { hooks.push(cb as (r: unknown) => void); } } } };
    installManifestWatch(vjs);
    installManifestWatch(vjs);
    expect(hooks).toHaveLength(1);
    hooks[0]!({ uri: 'https://x/v3/playlist.m3u8', requestType: 'hls-playlist', status: 410 });
    expect(lastManifestFailure('https://x/v3/playlist.m3u8')?.response.status).toBe(410);
    installManifestWatch(null);
  });
});
