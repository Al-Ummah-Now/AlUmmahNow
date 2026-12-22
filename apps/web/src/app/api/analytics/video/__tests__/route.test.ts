/**
 * @jest-environment node
 *
 * /api/analytics/video forwards one view per 'ready' event to the API and
 * passes the embed context through (docs/embeds/README.md §6).
 */
import type { NextRequest } from 'next/server';

jest.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }),
  },
}));
jest.mock('@opennextjs/cloudflare', () => ({ getCloudflareContext: async () => ({ env: { INTERNAL_API_KEY: { get: async () => 'k-1' } } }) }));
jest.mock('@/lib/logger-client', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { POST } from '../route';

const fetchMock = jest.fn();

function request(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return { json: async () => body, method: 'POST', url: 'https://alummahnow.net/api/analytics/video', headers: new Headers(headers) } as unknown as NextRequest;
}

beforeEach(() => {
  process.env.API_URL = 'https://videos.api.qa.alummahnow.net';
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  global.fetch = fetchMock as unknown as typeof fetch;
});

function forwarded(): Record<string, unknown> {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe('https://videos.api.qa.alummahnow.net/api/videos/v1/view');
  return JSON.parse((init as { body: string }).body);
}

describe('POST /api/analytics/video', () => {
  it('forwards the traffic source and external host of a view', async () => {
    await POST(request({
      events: [{ videoId: 'v1', eventType: 'ready' }],
      context: { source: 'watch', trafficSource: 'external', referrerHost: 'Example.org' },
    }));
    expect(forwarded()).toMatchObject({ trafficSource: 'external', referrerHost: 'example.org' });
  });

  const browser = {
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    'cf-ipcountry': 'EG',
    referer: 'https://alummahnow.net/ar/video/v1?utm_source=Telegram',
  };

  it('forwards the interface language and coarse viewer facts of a consented view', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'watch', trafficSource: 'home', uiLanguage: 'ar' } }, browser));
    const body = forwarded();
    expect(body).toMatchObject({ uiLanguage: 'ar', viewer: { device: 'phone', country: 'EG', campaign: 'telegram' } });
    expect(JSON.stringify(body)).not.toContain('iPhone');
  });

  it('shows the API the service key only with viewer facts', async () => {
    const keyOf = () => (fetchMock.mock.calls[0][1] as { headers: Record<string, string> }).headers['X-API-Key'];
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'watch', trafficSource: 'home' } }, browser));
    expect(keyOf()).toBe('k-1');
    fetchMock.mockClear();
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'watch' } }, browser));
    expect(keyOf()).toBeUndefined();
  });

  it('forwards neither without consent, and drops a language the site does not have', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'watch', uiLanguage: 'ar' } }, browser));
    expect(forwarded()).not.toHaveProperty('viewer');
    expect(forwarded()).not.toHaveProperty('uiLanguage');
    fetchMock.mockClear();
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'watch', trafficSource: 'home', uiLanguage: 'fr' } }, browser));
    expect(forwarded()).not.toHaveProperty('uiLanguage');
  });

  it('sends no source without consent context', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }] }));
    expect(forwarded()).not.toHaveProperty('trafficSource');
  });

  it('forwards retention reports without counting a view', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'retention', sessionId: 'session-1234', data: { buckets: [0, 1] } }] }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://videos.api.qa.alummahnow.net/api/videos/v1/retention');
    expect(JSON.parse((init as { body: string }).body)).toEqual({ buckets: [0, 1], sessionId: 'session-1234' });
  });

  describe('watch time and retention of one flush (#864)', () => {
    const watch = (videoId = 'v1', sessionId = 'session-1234') => ({ videoId, eventType: 'watch_time', sessionId, data: { seconds: 10 } });
    const reached = (videoId = 'v1', sessionId = 'session-1234') => ({ videoId, eventType: 'retention', sessionId, data: { buckets: [0, 1] } });
    const calls = () => fetchMock.mock.calls.map(([url, init]) => [String(url).split('/api/videos/')[1], JSON.parse((init as { body: string }).body)]);
    const send = async (events: unknown[]) => ((await POST(request({ events }))) as unknown as { body: { processed: unknown } }).body.processed;

    it('is one call to the API', async () => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, retention: true }) });
      expect(await send([watch(), reached()])).toMatchObject({ watchTime: 1, retention: 1 });
      expect(calls()).toEqual([['v1/watch-time', { seconds: 10, sessionId: 'session-1234', buckets: [0, 1] }]]);
    });

    it('sends the buckets on their own when the answer does not say it took them', async () => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
      expect(await send([watch(), reached()])).toMatchObject({ watchTime: 1, retention: 1 });
      expect(calls().map(([path]) => path)).toEqual(['v1/watch-time', 'v1/retention']);
    });

    it('sends the buckets on their own when the watch time is refused', async () => {
      fetchMock.mockResolvedValueOnce({ ok: false, status: 429 }).mockResolvedValueOnce({ ok: true });
      expect(await send([watch(), reached()])).toMatchObject({ watchTime: 0, retention: 1 });
      expect(calls().map(([path]) => path)).toEqual(['v1/watch-time', 'v1/retention']);
    });

    it('does not send them twice when it cannot know whether the API took them', async () => {
      fetchMock.mockRejectedValue(new Error('connection lost'));
      expect(await send([watch(), reached()])).toMatchObject({ watchTime: 0, retention: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('never joins another video or session', async () => {
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
      await send([watch(), reached('v2'), reached('v1', 'session-5678')]);
      expect(calls().map(([path, body]) => [path, 'buckets' in body]).sort()).toEqual([['v1/retention', true], ['v1/watch-time', false], ['v2/retention', true]]);
    });
  });

  it('forwards an embed view with its origin', async () => {
    await POST(request({
      events: [{ videoId: 'v1', eventType: 'ready' }, { videoId: 'v1', eventType: 'play' }],
      context: { source: 'embed', embedOrigin: 'https://www.alummahnow.net/page' },
    }));
    expect(forwarded()).toMatchObject({ source: 'embed', embedOrigin: 'https://www.alummahnow.net', referrer: 'embed' });
  });

  it('forwards a watch-page view without context', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }] }));
    const body = forwarded();
    expect(body).toMatchObject({ source: 'watch', referrer: 'direct' });
    expect(body).not.toHaveProperty('embedOrigin');
  });

  it('never trusts a forged context', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'ready' }], context: { source: 'admin', embedOrigin: 'x' } }));
    expect(forwarded()).toMatchObject({ source: 'watch' });
  });

  it('counts nothing without a ready event', async () => {
    await POST(request({ events: [{ videoId: 'v1', eventType: 'play' }], context: { source: 'embed' } }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    '../../admin/users',
    'v1/../../x',
    'v1?redirect=https://evil.example',
    'https://evil.example/',
    '//evil.example',
    'v1#frag',
    'a'.repeat(200),
    42,
  ])('never forwards a view for the untrusted id %p (request forgery)', async (videoId) => {
    await POST(request({ events: [{ videoId, eventType: 'ready' }] }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
