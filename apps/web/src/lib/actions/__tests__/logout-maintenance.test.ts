/**
 * @jest-environment node
 *
 * Real end-to-end tests for web server sign-out fail-closed maintenance handling:
 * when /token/revoke returns 503 with X-Error-Expected: maintenance AND
 * /token/revoke/defer returns 500, SessionManager, multi-account actions,
 * and actions.logout keep the session cookies intact and return maintenance.
 */

type Jar = Map<string, string>;
const jar: Jar = new Map();
const mockRedirect = jest.fn();

jest.mock('next/headers', () => ({
  headers: async () => new Map([['host', 'videos.qa.alummahnow.net']]),
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) as string } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => {
      jar.set(name, value);
    },
    delete: (name: string) => {
      jar.delete(name);
    },
  }),
}));
jest.mock('next/navigation', () => ({ redirect: (url: string) => mockRedirect(url) }));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/lib/logger-server', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn() },
}));

import { SessionManager } from '../../auth/session-manager';
import { SESSION_COOKIE_NAME } from '../../auth/session-cookie';
import { logout } from '../../actions';
import { logoutAllAccounts, logoutCurrentAccount, removeUserAccount } from '../multi-account';

const originalIssuer = process.env.Issuer;
const originalFetch = global.fetch;

function seedSessionCookie() {
  const payload = {
    activeUserId: 'usr_1',
    activeChannelId: null,
    accounts: {
      usr_1: {
        userId: 'usr_1',
        email: 'u1@example.com',
        displayName: 'User One',
        accessToken: 'header.payload.sig',
        refreshToken: 'usr_1:rt_secret',
        expiresAt: Date.now() + 900_000,
        lastActivity: Date.now(),
        isActive: true,
        channels: [],
        activeChannelId: null,
      },
    },
  };
  jar.set(SESSION_COOKIE_NAME, JSON.stringify(payload));
}

beforeEach(() => {
  jar.clear();
  mockRedirect.mockReset();
  process.env.Issuer = 'https://auth.qa.alummahnow.net';
  seedSessionCookie();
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
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalIssuer === undefined) delete process.env.Issuer;
  else process.env.Issuer = originalIssuer;
});

it('leaves the session cookie intact across logoutAllAccounts, logoutCurrentAccount, removeUserAccount, and actions.logout when defer returns 500', async () => {
  const initialCookie = jar.get(SESSION_COOKIE_NAME);
  expect(initialCookie).toBeTruthy();

  expect(await logoutAllAccounts('en')).toEqual({ signOutUrl: null, maintenance: true });
  expect(jar.get(SESSION_COOKIE_NAME)).toBe(initialCookie);
  expect(await SessionManager.getAllSessions()).toHaveLength(1);

  expect(await logoutCurrentAccount('ar')).toEqual({ signOutUrl: null, maintenance: true });
  expect(jar.get(SESSION_COOKIE_NAME)).toBe(initialCookie);

  expect(await removeUserAccount('usr_1')).toEqual({ maintenance: true });
  expect(jar.get(SESSION_COOKIE_NAME)).toBe(initialCookie);

  expect(await logout('en')).toEqual({ maintenance: true });
  expect(jar.get(SESSION_COOKIE_NAME)).toBe(initialCookie);
  expect(mockRedirect).not.toHaveBeenCalled();
});
