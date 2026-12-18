/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET as login } from '../../auth/login/route';
import { GET as callback } from '../route';

const jar = new Map<string, string>();
const deleteCookie = jest.fn(({ name }: { name: string; path: string }) => jar.delete(name));
const exchange = jest.fn();
const authorize = jest.fn();

jest.mock('next/headers', () => ({ cookies: async () => ({ delete: deleteCookie }) }));
jest.mock('@/lib/auth/openauth-client', () => ({ getOpenAuthClient: () => ({ authorize }) }));
jest.mock('@/lib/actions', () => ({ getClient: async () => ({ exchange }) }));
jest.mock('@/lib/auth', () => ({ setTokens: jest.fn() }));
jest.mock('@/lib/auth/session-manager', () => ({
  SessionManager: { addAccount: jest.fn(), getActiveSession: async () => ({ accessToken: 'signed-in' }) },
}));
jest.mock('@/lib/api/profiles-client', () => ({ checkProfileExists: async () => true }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const origin = 'https://videos.example';
const attempts = [
  { locale: 'en', returnPath: '/en/video/first', verifier: 'verifier-first', code: 'code-first' },
  { locale: 'ar', returnPath: '/ar/video/second', verifier: 'verifier-second', code: 'code-second' },
] as const;

beforeEach(() => {
  jar.clear();
  jest.clearAllMocks();
});

async function start(attempt: typeof attempts[number]) {
  authorize.mockResolvedValueOnce({
    url: 'https://auth.example/authorize?state=replace-me',
    challenge: { verifier: attempt.verifier },
  });
  const startUrl = new URL('/api/auth/login', origin);
  startUrl.search = new URLSearchParams({ locale: attempt.locale, return: attempt.returnPath }).toString();
  const response = await login(new NextRequest(startUrl));
  const state = new URL(response.headers.get('location')!).searchParams.get('state')!;
  const [cookie] = response.cookies.getAll();
  jar.set(cookie.name, cookie.value);
  return { ...attempt, cookie: cookie.name, state };
}

function complete(attempt: Pick<Awaited<ReturnType<typeof start>>, 'code' | 'state'>) {
  const url = new URL('/api/callback', origin);
  url.search = new URLSearchParams({ state: attempt.state, code: attempt.code }).toString();
  return callback(new NextRequest(url, {
    headers: { Cookie: [...jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; ') },
  }));
}

it.each([
  ['older callback first', 0, 1],
  ['older callback last', 1, 0],
])('completes overlapping sign-ins with the %s', async (_order, firstIndex, secondIndex) => {
  const started = [await start(attempts[0]), await start(attempts[1])];
  const first = started[firstIndex];
  const second = started[secondIndex];
  expect(first.cookie).not.toBe(second.cookie);
  exchange.mockResolvedValue({
    err: false,
    tokens: { access: 'header.' + btoa(JSON.stringify({ type: 'user', properties: { id: 'u1', email: 'user@example.test' } })) + '.signature', refresh: 'refresh' },
  });

  const completedFirst = await complete(first);
  expect(completedFirst.headers.get('location')).toBe(origin + first.returnPath);
  expect(exchange).toHaveBeenNthCalledWith(1, first.code, origin + '/api/callback', first.verifier);
  expect(deleteCookie).toHaveBeenNthCalledWith(1, { name: first.cookie, path: '/api/callback' });
  expect([...jar.keys()]).toEqual([second.cookie]);

  // A retry of the spent callback must leave the still-pending sign-in alone.
  await complete(first);
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(deleteCookie).toHaveBeenCalledTimes(1);
  expect([...jar.keys()]).toEqual([second.cookie]);

  const completedSecond = await complete(second);
  expect(completedSecond.headers.get('location')).toBe(origin + second.returnPath);
  expect(exchange).toHaveBeenNthCalledWith(2, second.code, origin + '/api/callback', second.verifier);
  expect(deleteCookie).toHaveBeenNthCalledWith(2, { name: second.cookie, path: '/api/callback' });
  expect(jar.size).toBe(0);
});
