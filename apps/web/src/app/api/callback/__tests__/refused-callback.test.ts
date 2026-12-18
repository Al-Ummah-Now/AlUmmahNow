/**
 * @jest-environment node
 *
 * #2200: production refused ~12 sign-in callbacks a day with "state does not match this
 * browser" and sent the person to the error page. The attempt cookie lived 10 minutes while
 * the auth server keeps a sign-in for 24 hours, so a slow sign-up was turned away. Now a
 * person's callback without an attempt starts sign-in again (nothing is exchanged), once;
 * the refusal logs why.
 */
import { NextRequest } from 'next/server';
import { GET as login } from '../../auth/login/route';
import { GET as callback } from '../route';

const jar = new Map<string, string>();
const deleteCookie = jest.fn(({ name }: { name: string; path: string }) => jar.delete(name));
const exchange = jest.fn();
const authorize = jest.fn();
const warn = jest.fn();
const info = jest.fn();

jest.mock('next/headers', () => ({ cookies: async () => ({ delete: deleteCookie }) }));
jest.mock('@/lib/auth/openauth-client', () => ({ getOpenAuthClient: () => ({ authorize }) }));
jest.mock('@/lib/actions', () => ({ getClient: async () => ({ exchange }) }));
jest.mock('@/lib/auth', () => ({ setTokens: jest.fn() }));
let signedIn = false;
jest.mock('@/lib/auth/session-manager', () => ({
  SessionManager: { addAccount: jest.fn(async () => { signedIn = true; }), getActiveSession: async () => (signedIn ? { accessToken: 'signed-in' } : null) },
}));
jest.mock('@/lib/api/profiles-client', () => ({ checkProfileExists: async () => true }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: (...a: unknown[]) => info(...a), warn: (...a: unknown[]) => warn(...a), error: jest.fn(), debug: jest.fn() } }));

const origin = 'https://videos.example';
const BROWSER = { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-site', 'user-agent': 'Mozilla/5.0 (iPhone) AppleWebKit Safari', referer: 'https://auth.example/password/verify?email=x' };
const TOKENS = { access: 'header.' + btoa(JSON.stringify({ type: 'user', properties: { id: 'u1', email: 'user@example.test' } })) + '.signature', refresh: 'refresh' };

beforeEach(() => {
  jar.clear();
  signedIn = false;
  jest.clearAllMocks();
});

async function start(path: string, verifier: string) {
  authorize.mockResolvedValueOnce({ url: 'https://auth.example/authorize?state=replace-me', challenge: { verifier } });
  const response = await login(new NextRequest(new URL(path, origin)));
  const state = new URL(response.headers.get('location')!).searchParams.get('state')!;
  const [cookie] = response.cookies.getAll();
  jar.set(cookie.name, cookie.value);
  return { state, cookie: cookie.name, maxAge: cookie.maxAge };
}

function complete(state: string, code: string, headers: Record<string, string> = BROWSER) {
  const url = new URL('/api/callback', origin);
  url.search = new URLSearchParams({ state, code }).toString();
  const cookie = [...jar].map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; ');
  return callback(new NextRequest(url, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } }));
}

const refusal = () => warn.mock.calls.find(([m]) => String(m).includes('Refused'))?.[1];

it('a sign-in whose attempt expired starts again and ends signed in, never on the error page', async () => {
  const first = await start('/api/auth/login?locale=ar&return=/ar/video/abc', 'verifier-1');
  expect(first.maxAge).toBe(3600);
  jar.delete(first.cookie); // the person took longer than the cookie lived
  jar.set('preferred-language', 'ar');

  const refused = await complete(first.state, 'code-1');
  expect(refused.headers.get('location')).toBe(`${origin}/api/auth/login?locale=ar&restart=1`);
  expect(exchange).not.toHaveBeenCalled();
  expect(refusal()).toMatchObject({ reason: 'no_attempt', outcome: 'restart', hasCode: true, attemptCookies: 0, refererHost: 'auth.example' });
  jar.delete('preferred-language');
  // The referer's query (an e-mail here) never reaches the log
  expect(JSON.stringify(refusal())).not.toContain('email');

  // The restart is a normal sign-in with a marked state; the auth server answers with a code
  const again = await start(refused.headers.get('location')!, 'verifier-2');
  expect(again.state).toMatch(/^r[a-f0-9]{63}$/);
  exchange.mockResolvedValue({ err: false, tokens: TOKENS });
  const done = await complete(again.state, 'code-2');
  expect(exchange).toHaveBeenCalledWith('code-2', `${origin}/api/callback`, 'verifier-2');
  expect(done.headers.get('location')).toBe(`${origin}/ar`);
});

it('a restarted attempt that loses its cookie again goes to the error page (no loop)', async () => {
  const again = await start('/api/auth/login?locale=en&restart=1', 'verifier-2');
  jar.delete(again.cookie);
  const refused = await complete(again.state, 'code-2');
  expect(refused.headers.get('location')).toBe(`${origin}/en/auth/error`);
  expect(refusal()).toMatchObject({ reason: 'restart_cookie_lost', outcome: 'error' });
  expect(exchange).not.toHaveBeenCalled();
});

it('an old callback (back button, reused URL) next to a pending attempt restarts and leaves that attempt alone', async () => {
  const pending = await start('/api/auth/login?locale=en', 'verifier-1');
  const refused = await complete('e'.repeat(64), 'old-code');
  expect(refused.headers.get('location')).toBe(`${origin}/api/auth/login?locale=en&restart=1`);
  expect(refusal()).toMatchObject({ reason: 'other_attempts_only', attemptCookies: 1 });
  expect(deleteCookie).not.toHaveBeenCalled();
  expect(jar.has(pending.cookie)).toBe(true);
  expect(exchange).not.toHaveBeenCalled();
});

it('a callback with no or a malformed state is not restarted: the auth server never sends one', async () => {
  for (const state of ['', 'x']) {
    const url = new URL('/api/callback', origin);
    url.search = new URLSearchParams(state ? { state, code: 'c' } : { code: 'c' }).toString();
    const res = await callback(new NextRequest(url, { headers: BROWSER }));
    expect(res.headers.get('location')).toBe(`${origin}/en/auth/error`);
  }
});

it('a link preview or bot is not sent into a sign-in', async () => {
  const refused = await complete('e'.repeat(64), 'code', { 'user-agent': 'Slackbot-LinkExpanding 1.0' });
  expect(refused.headers.get('location')).toBe(`${origin}/en/auth/error`);
  expect(refusal()).toMatchObject({ reason: 'no_attempt', outcome: 'error' });
});

it('a background fetch of the callback is not a sign-in either', async () => {
  const refused = await complete('e'.repeat(64), 'code', { ...BROWSER, 'sec-fetch-mode': 'cors' });
  expect(refused.headers.get('location')).toBe(`${origin}/en/auth/error`);
});

it('a silent attempt without its cookie goes back to the site anonymous', async () => {
  const url = new URL('/api/callback', origin);
  url.search = new URLSearchParams({ state: 'e'.repeat(64), error: 'login_required' }).toString();
  const res = await callback(new NextRequest(url, { headers: BROWSER }));
  expect(res.headers.get('location')).toBe(`${origin}/en`);
  expect(refusal()).toMatchObject({ outcome: 'back', authError: 'login_required' });
});

it('logs how long a slow attempt took (it was refused before #2200)', async () => {
  const now = Date.now();
  const spy = jest.spyOn(Date, 'now').mockReturnValue(now - 25 * 60 * 1000);
  const attempt = await start('/api/auth/login?locale=en', 'verifier-1');
  spy.mockRestore();
  exchange.mockResolvedValue({ err: false, tokens: TOKENS });
  const done = await complete(attempt.state, 'code-1');
  expect(done.headers.get('location')).toBe(`${origin}/en`);
  expect(info).toHaveBeenCalledWith('[OAuth Callback] Slow sign-in attempt', expect.objectContaining({ silent: false }));
  const age = info.mock.calls.find(([m]) => m === '[OAuth Callback] Slow sign-in attempt')![1].ageSeconds;
  expect(age).toBeGreaterThanOrEqual(25 * 60 - 1);
});
