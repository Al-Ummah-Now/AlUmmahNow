/**
 * @jest-environment node
 *
 * Signing out of one of two accounts while another request is in flight
 * (main CI, multi-account.spec.ts:146). Each request here reads its own copy
 * of the browser's cookies when it starts, and its Set-Cookie headers reach
 * the browser only when it "responds", in the order the test chooses. Before
 * the fix, a response that read A+B before the sign-out and landed after it
 * put A back in the session.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type Request = { snapshot: Map<string, string>; response: Map<string, string | null> };
const browser = new Map<string, string>();
const current = new AsyncLocalStorage<Request>();

jest.mock('next/headers', () => ({
  cookies: async () => {
    const req = current.getStore();
    if (!req) throw new Error('outside a request');
    return {
      get: (name: string) => (req.snapshot.has(name) ? { name, value: req.snapshot.get(name) as string } : undefined),
      // Like Next's response cookies: one Set-Cookie per name, the last one wins
      set: (name: string, value: string) => { req.snapshot.set(name, value); req.response.set(name, value); },
      delete: (name: string) => { req.snapshot.delete(name); req.response.set(name, null); },
    };
  },
  headers: async () => ({ get: () => 'web.example' }),
}));

const apiRequestServer = jest.fn();
jest.mock('../../api/api-client', () => ({
  apiRequestServer: (...args: unknown[]) => apiRequestServer(...args),
  buildApiUrl: (p: string) => `https://api.example${p}`,
  buildQueryParams: () => '',
}));
jest.mock('../openauth-client', () => ({ getOpenAuthClient: jest.fn() }));
jest.mock('../../auth', () => ({ subjects: {} }));
jest.mock('@/lib/logger-server', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn() } }));

// Signing out revokes the account's sign-in (KV, keyed by its sid: every token of it)
const revokedUsers = new Set<string>();
jest.mock('../revoke-on-sign-out', () => ({
  revokeTokensOnSignOut: async (accounts: Array<{ userId: string }>) => {
    for (const a of accounts) revokedUsers.add(a.userId);
    return true;
  },
}));
jest.mock('../token-revocation', () => ({
  isWebTokenRevoked: jest.fn(async (_token: string, userId?: string) => revokedUsers.has(userId ?? '')),
}));

import { SessionManager, type SessionData } from '../session-manager';
import { readSessionValue } from '../session-cookie';
import { __resetTokenRefreshStateForTests } from '../token-refresh';
import { MINUTE, jwt } from './token-fixtures';

/** Starts a request on the browser's cookies as they are now; respond() hands its Set-Cookies to the browser. */
function start<T>(work: () => Promise<T>): { done: Promise<T>; respond: () => void } {
  const req: Request = { snapshot: new Map(browser), response: new Map() };
  const done = current.run(req, work);
  return {
    done,
    respond: () => {
      for (const [name, value] of req.response) {
        if (value === null) browser.delete(name);
        else browser.set(name, value);
      }
    },
  };
}

async function request<T>(work: () => Promise<T>): Promise<T> {
  const r = start(work);
  const result = await r.done;
  r.respond();
  return result;
}

function browserSession(): SessionData | null {
  const value = readSessionValue({ get: (name: string) => (browser.has(name) ? { value: browser.get(name) as string } : undefined) });
  return value ? (JSON.parse(value) as SessionData) : null;
}

async function signIn(userId: string, accessToken: string, refreshToken: string) {
  await request(() => SessionManager.addAccount({ accessToken, refreshToken, expiresIn: 900 } as never, { id: userId, email: `${userId}@example.com` } as never));
}

/** B, then A (A active), stored the way the app writes them (split across cookies when big). */
async function signInBoth(accessTokenA: string) {
  await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
  await signIn('uA', accessTokenA, 'rA');
}

const originalFetch = global.fetch;
const originalIssuer = process.env.Issuer;

beforeEach(() => {
  browser.clear();
  revokedUsers.clear();
  __resetTokenRefreshStateForTests();
  apiRequestServer.mockReset().mockImplementation(async (opts: { url: string }) =>
    opts.url.endsWith('/api/channels/access') ? { success: true, data: [] } : null);
  process.env.Issuer = 'https://auth.example';
});
afterEach(() => {
  global.fetch = originalFetch;
  process.env.Issuer = originalIssuer;
});

describe('signing out of A while a request that read A+B is in flight', () => {
  it('a refresh paused before the sign-out and answering after it does not put A back', async () => {
    // A's token is about to expire, so a read refreshes it (a paused /token call)
    await signInBoth(jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE));
    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uA', 'uB']);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let paused!: () => void;
    const reachedIssuer = new Promise<void>((resolve) => { paused = resolve; });
    global.fetch = (async () => {
      paused();
      await gate;
      return new Response(JSON.stringify({ access_token: jwt('uA', Date.now(), 15 * MINUTE), refresh_token: 'rA2', expires_in: 900 }), { status: 200 });
    }) as unknown as typeof fetch;

    // 1. A session read captures A+B and pauses in the refresh
    const stale = start(() => SessionManager.ensureFreshActiveSession());
    await reachedIssuer;

    // 2. The sign-out of A answers first: the browser holds B alone
    await request(() => SessionManager.removeAccount('uA'));
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);

    // 3. The paused read answers after it
    release();
    await stale.done;
    stale.respond();

    const after = browserSession()!;
    expect(Object.keys(after.accounts)).toEqual(['uB']);
    expect(after.activeUserId).toBe('uB');
  });

  it('a response computed before the sign-out but landing after it: A is never usable and the next read removes it', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));

    // A channel reload for A (a new channel, so it writes the cookie): done
    // before the sign-out, its response lands after
    apiRequestServer.mockImplementation(async (opts: { url: string }) => (opts.url.endsWith('/api/channels/access')
      ? { success: true, data: [{ id: 'chA', name: 'A channel', userId: 'uA', role: 'owner', isMain: true }] }
      : null));
    const stale = start(() => SessionManager.loadUserChannels('uA'));
    await stale.done;
    await request(() => SessionManager.removeAccount('uA'));
    stale.respond();
    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uA', 'uB']); // the late Set-Cookie

    // The switcher never lists A, and A cannot be used or made active
    const session = await request(() => SessionManager.getActiveSession());
    expect(session?.userId).toBe('uB');
    expect(session?.availableAccounts.map((a) => a.userId)).toEqual(['uB']);
    expect((await request(() => SessionManager.getAllSessions())).map((a) => a.userId)).toEqual(['uB']);
    expect(await request(() => SessionManager.getValidAccessToken('uA'))).toBeNull();
    await expect(request(() => SessionManager.setActiveAccount('uA'))).rejects.toThrow('Account not found');

    // Removed for good by the first read that could write
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
    expect(browserSession()!.activeUserId).toBe('uB');
  });

  it('signing back in to A after the sign-out works', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    await request(() => SessionManager.removeAccount('uA'));

    // A new sign-in: a new sid, not covered by the sign-out's revocation
    revokedUsers.clear();
    await signIn('uA', jwt('uA', Date.now() + 1000, 15 * MINUTE), 'rA3');

    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uA', 'uB']);
    expect(browserSession()!.activeUserId).toBe('uA');
  });
});
