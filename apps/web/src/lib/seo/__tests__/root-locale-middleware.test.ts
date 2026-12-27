/** @jest-environment node */
/**
 * `/` → `/en|ar` in the Next middleware (`next dev`, `next start`): an absolute Location, the same
 * rule and caching as the deployed worker.ts answer (lib/seo/root-locale.ts). A relative Location
 * made Next throw "Invalid URL" and left the visitor on a blank `/` (seen after sign-in on a local
 * `next start`).
 */
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

jest.mock('react', () => ({ ...jest.requireActual('react'), cache: <T,>(fn: T) => fn }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('@/lib/channel-loaders', () => ({ loadChannelByHandle: jest.fn(), loadChannelById: jest.fn() }));
jest.mock('@/lib/api/server-auth', () => ({ getServerAuthContext: jest.fn() }));

const event = { waitUntil: () => undefined } as never;

describe('root redirect in the middleware', () => {
  it.each([
    ['unsupported primary language', { 'accept-language': 'fr, ar;q=0.9' }, 'http://localhost:3001/en?ref=mail'],
    ['no preference', {}, 'http://localhost:3001/en?ref=mail'],
    ['the saved language', { cookie: 'preferred-language=ar' }, 'http://localhost:3001/ar?ref=mail'],
    ['the browser language', { 'accept-language': 'ar-EG,ar;q=0.9,en;q=0.5' }, 'http://localhost:3001/ar?ref=mail'],
  ])('answers / with an absolute Location (%s)', async (_label, headers, location) => {
    const res = await middleware(new NextRequest('http://localhost:3001/?ref=mail', { headers }), event);
    expect(res?.status).toBe(307);
    expect(res?.headers.get('location')).toBe(location);
    expect(res?.headers.get('cache-control')).toBe('private, max-age=600');
    expect(res?.headers.get('vary')).toBe('Cookie, Accept-Language');
  });
});

it.each([
  ['/search?q=abc', 'ar-EG', '', '/ar/search?q=abc'],
  ['/search?q=abc', 'fr, ar;q=0.5', '', '/en/search?q=abc'],
  ['/video?vid=abc', 'ar', '', '/ar/video/abc'],
  ['/video?vid=abc', 'ar', 'preferred-language=en', '/en/video/abc'],
])('uses the same language choice on an unprefixed link %s with %s', async (path, language, cookie, expected) => {
  const headers = { 'accept-language': language, cookie };
  const response = await middleware(new NextRequest(`http://localhost:3001${path}`, { headers }), event);
  expect(response.headers.get('location')).toBe(`http://localhost:3001${expected}`);
  expect(response.headers.get('vary')).toBe('Cookie, Accept-Language');
  expect(response.headers.get('cache-control')).toBe('private, max-age=600');
});

it('returns the page routing response while the visit POST is still pending', async () => {
  const previous = process.env.API_URL;
  process.env.API_URL = 'http://localhost:3086';
  let finish!: (response: Response) => void;
  const post = jest.spyOn(global, 'fetch').mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const pending: Promise<unknown>[] = [];
  try {
    const request = new NextRequest('http://localhost:3001/en/video/abc', { headers: { accept: 'text/html', 'user-agent': 'Mozilla/5.0' } });
    const res = await middleware(request, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
    expect(res.status).toBe(200);
    expect(post).toHaveBeenCalledWith('http://localhost:3086/api/analytics/events', expect.objectContaining({ method: 'POST' }));
    expect(pending).toHaveLength(1);
  } finally {
    finish(new Response(null, { status: 202 }));
    await Promise.all(pending);
    post.mockRestore();
    if (previous === undefined) delete process.env.API_URL;
    else process.env.API_URL = previous;
  }
});

it.each([
  ['https://videos.qa.alummahnow.net/ar/moderation/review/r-1', 'https://admin.qa.alummahnow.net/moderation/review/r-1'],
  ['https://videos.alummahnow.net/moderation/review/r-1', 'https://admin.alummahnow.net/moderation/review/r-1'],
])('sends a reviewer’s notification to the held item on the admin site: %s', async (url, location) => {
  const res = await middleware(new NextRequest(url, { headers: { host: new URL(url).host } }), event);
  expect(res.status).toBe(307);
  expect(res.headers.get('location')).toBe(location);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
});
