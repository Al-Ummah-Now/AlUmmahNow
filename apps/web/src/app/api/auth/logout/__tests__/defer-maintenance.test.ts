/**
 * @jest-environment node
 *
 * End-to-end check on GET /api/auth/logout when maintenance is active and
 * POST /token/revoke/defer fails (500): returns 503 with Retry-After: 120 and
 * leaves the session cookies untouched.
 */
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

import { NextRequest } from 'next/server';
import { GET } from '../route';

const originalIssuer = process.env.Issuer;
const originalFetch = global.fetch;

beforeEach(() => {
  process.env.Issuer = 'https://auth.example';
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalIssuer === undefined) delete process.env.Issuer;
  else process.env.Issuer = originalIssuer;
});

it('answers 503 maintenance and keeps cookies intact when defer returns 500 during maintenance', async () => {
  global.fetch = jest.fn(async (url: string | URL | Request) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/token/revoke')) {
      return new Response('Service Unavailable', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
    }
    if (pathname.endsWith('/token/revoke/defer')) {
      return new Response('Internal Server Error', { status: 500 });
    }
    throw new Error(`Unexpected fetch ${pathname}`);
  }) as unknown as typeof fetch;

  const value = JSON.stringify({
    activeUserId: 'u1',
    activeChannelId: null,
    accounts: { u1: { userId: 'u1', refreshToken: 'user:1:r' } },
  });
  const response = await GET(new NextRequest('https://web.example/api/auth/logout', {
    headers: { cookie: `al_ummah_session=${encodeURIComponent(value)}` },
  }));

  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('120');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  await expect(response.json()).resolves.toMatchObject({ code: 'maintenance' });
  expect(response.headers.getSetCookie()).toEqual([]);
});
