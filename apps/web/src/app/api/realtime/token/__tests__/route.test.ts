/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET } from '../route';
import { SESSION_COOKIE_NAME, readSessionValue } from '@/lib/auth/session-cookie';
import type { SessionData } from '@/lib/auth/session-manager';
import { __resetTokenRefreshStateForTests } from '@/lib/auth/token-refresh';
import { MINUTE, fakeIssuer, jwt } from '@/lib/auth/__tests__/token-fixtures';
import { mintRealtimeTicket, realtimeHttpOrigin } from '@/lib/auth/realtime-ticket';
import { logger } from '@/lib/logger-server';

jest.mock('@/lib/logger-server', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), trace: jest.fn(), warn: jest.fn() },
}));
jest.mock('@opennextjs/cloudflare', () => ({
  getCloudflareContext: async () => ({ env: {} }),
}));
jest.mock('@/lib/auth/token-revocation', () => ({
  webTokenRevocationStatus: async () => 'live',
}));
jest.mock('@/lib/auth/revoke-on-sign-out', () => ({ revokeTokensOnSignOut: jest.fn() }));
jest.mock('@/lib/auth/openauth-client', () => ({ getOpenAuthClient: jest.fn() }));
jest.mock('@/lib/auth', () => ({ subjects: {} }));

const jar = new Map<string, string>();
const mockCookies = jest.fn(async () => ({
  getAll: () => [...jar].map(([name, value]) => ({ name, value })),
  get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
  set: (name: string, value: string) => jar.set(name, value),
  delete: (name: string) => jar.delete(name),
}));
jest.mock('next/headers', () => ({ cookies: () => mockCookies() }));

const originalFetch = global.fetch;
const originalEnv = process.env;
const now = Date.UTC(2026, 11, 4);
const accessToken = jwt('account-a', now, 15 * MINUTE);
const opaque = 'wst_opaque123';
const authUrl = 'https://auth.example/token';
const ticketUrl = 'https://realtime.example/internal/ws-ticket';
const request = (site = 'same-origin') => new NextRequest('https://videos.test/api/realtime/token', {
  headers: { 'sec-fetch-site': site },
});

function writeSession(userId: string, accessToken: string, refreshToken: string) {
  const data: SessionData = {
    activeUserId: userId,
    activeChannelId: null,
    accounts: {
      [userId]: { userId, accessToken, refreshToken, email: 'test@example.com', displayName: 'Test', channels: [], activeChannelId: null, lastActivity: now },
    },
  };
  jar.set(SESSION_COOKIE_NAME, JSON.stringify(data));
}

function mockUpstreams(responses: Parameters<typeof fakeIssuer>[0]) {
  const issuer = fakeIssuer(responses);
  const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (url === authUrl) return issuer.fetchImpl(url, init);
    if (url === ticketUrl) return Response.json({ ticket: opaque });
    throw new Error('Unexpected upstream');
  });
  global.fetch = fetchMock;
  return { fetchMock, issuer };
}

function ticketRequest(token: string) {
  return expect.objectContaining({
    method: 'POST',
    redirect: 'manual',
    headers: { 'X-API-Key': 'test-internal-key', Authorization: `Bearer ${token}` },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jar.clear();
  __resetTokenRefreshStateForTests();
  process.env = {
    ...originalEnv,
    Issuer: 'https://auth.example',
    WEBSOCKET_URL: 'wss://realtime.example/ws',
    INTERNAL_API_KEY: 'test-internal-key',
  };
  writeSession('account-a', accessToken, 'refresh-a');
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
  process.env = originalEnv;
});

it('converts WebSocket URLs to HTTP origins', () => {
  expect(realtimeHttpOrigin('wss://realtime.alummahnow.net/ws')).toBe('https://realtime.alummahnow.net');
  expect(realtimeHttpOrigin('ws://localhost:3087/ws')).toBe('http://localhost:3087');
  expect(realtimeHttpOrigin('javascript:alert(1)')).toBeNull();
  expect(realtimeHttpOrigin(undefined)).toBeNull();
});

it('returns only the opaque ticket with no-store and exchanges the access token server-side', async () => {
  const fetchMock = jest.fn(async () => Response.json({ ticket: opaque }));
  global.fetch = fetchMock;

  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ ticket: opaque });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith(ticketUrl, ticketRequest(accessToken));
});

it('reuses the session token inside the default two-minute refresh window, then refreshes and saves the rotated pair at expiry', async () => {
  const expiresAt = now + 15 * MINUTE;
  const rotatedToken = jwt('account-a', expiresAt, 15 * MINUTE);
  const { fetchMock, issuer } = mockUpstreams({ 'refresh-a': { access: rotatedToken, refresh: 'rotated-a' } });

  jest.mocked(Date.now).mockReturnValue(expiresAt - 30_000);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await GET(request())).status).toBe(200);
  }
  expect(issuer.mock).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls).toEqual([
    [ticketUrl, ticketRequest(accessToken)],
    [ticketUrl, ticketRequest(accessToken)],
  ]);

  jest.mocked(Date.now).mockReturnValue(expiresAt);
  expect((await GET(request())).status).toBe(200);
  expect(issuer.mock).toHaveBeenCalledTimes(1);
  expect(issuer.mock).toHaveBeenCalledWith(authUrl, expect.objectContaining({
    method: 'POST',
    body: 'grant_type=refresh_token&refresh_token=refresh-a',
  }));
  expect(fetchMock).toHaveBeenLastCalledWith(ticketUrl, ticketRequest(rotatedToken));
  const saved = JSON.parse(readSessionValue({
    get: name => jar.has(name) ? { value: jar.get(name)! } : undefined,
    getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
  })!) as SessionData;
  expect(saved.accounts['account-a']).toMatchObject({
    accessToken: rotatedToken,
    refreshToken: 'rotated-a',
    expiresAt: expiresAt + 15 * MINUTE,
  });

  expect((await GET(request())).status).toBe(200);
  expect(issuer.mock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenLastCalledWith(ticketUrl, ticketRequest(rotatedToken));
});

it.each(['account-a', 'account-b'])('uses the current cookie after switching to a separate session for %s', async (userId) => {
  const { fetchMock, issuer } = mockUpstreams({});
  expect((await GET(request())).status).toBe(200);

  const otherToken = jwt(userId, now - MINUTE, 15 * MINUTE);
  writeSession(userId, otherToken, 'refresh-other');
  expect((await GET(request())).status).toBe(200);

  expect(issuer.mock).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls).toEqual([
    [ticketUrl, ticketRequest(accessToken)],
    [ticketUrl, ticketRequest(otherToken)],
  ]);
});

it('does not send an expired access token when Auth is temporarily unavailable', async () => {
  jest.mocked(Date.now).mockReturnValue(now + 15 * MINUTE);
  const { fetchMock } = mockUpstreams({ 'refresh-a': { status: 503, error: 'temporarily_unavailable' } });

  const response = await GET(request());
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('retry-after')).toBe('5');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith(authUrl, expect.anything());
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('Token refresh failed temporarily'),
    expect.objectContaining({ userId: 'account-a', reason: 'temporarily_unavailable' }),
  );
});

it('gives every tab a ticket when their sockets re-authenticate together and Auth answers slowly', async () => {
  // The shared token expired: each tab's socket got AUTH_EXPIRED at the same moment.
  // Time moves for real here, so a waiter that gives up before Auth answers fails the test.
  const startedPerf = performance.now();
  jest.mocked(Date.now).mockImplementation(() => now + 15 * MINUTE + Math.round(performance.now() - startedPerf));
  const rotatedToken = jwt('account-a', now + 15 * MINUTE, 15 * MINUTE);
  const issuer = fakeIssuer({ 'refresh-a': { access: rotatedToken, refresh: 'rotated-a' } });
  global.fetch = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (url === authUrl) {
      await new Promise((resolve) => setTimeout(resolve, 1_300));
      return issuer.fetchImpl(url, init);
    }
    if (url === ticketUrl) return Response.json({ ticket: opaque });
    throw new Error('Unexpected upstream');
  }) as typeof fetch;

  const responses = await Promise.all([GET(request()), GET(request()), GET(request())]);
  expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(issuer.mock).toHaveBeenCalledTimes(1);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('returns a no-store failure when minting redirects, fails or returns a raw JWT', async () => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce(Response.redirect('https://unexpected.example'))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ ticket: accessToken }));

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'realtime unavailable' });
  }
  expect(await mintRealtimeTicket(accessToken, { origin: 'https://realtime.example', apiKey: '' })).toBeNull();
});

it('does not mint a ticket when signed out or requested cross-origin', async () => {
  const fetchMock = jest.fn();
  global.fetch = fetchMock;
  expect((await GET(request('same-site'))).status).toBe(403);
  expect(mockCookies).not.toHaveBeenCalled();

  jar.clear();
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ticket: null });
  expect(fetchMock).not.toHaveBeenCalled();
});
