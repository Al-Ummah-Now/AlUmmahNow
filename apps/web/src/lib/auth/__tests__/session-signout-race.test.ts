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

type CookieEntry = { value: string; maxAge?: number };
type Request = { snapshot: Map<string, string>; response: Map<string, CookieEntry | null> };
const browser = new Map<string, string>();
const browserMaxAge = new Map<string, number | undefined>();
const current = new AsyncLocalStorage<Request>();

jest.mock('next/headers', () => ({
  cookies: async () => {
    const req = current.getStore();
    if (!req) throw new Error('outside a request');
    return {
      get: (name: string) => (req.snapshot.has(name) ? { name, value: req.snapshot.get(name) as string } : undefined),
      getAll: () => [...req.snapshot].map(([name, value]) => ({name, value})),
      // Like Next's response cookies: one Set-Cookie per name, the last one wins
      set: (name: string, value: string, options?: { maxAge?: number }) => {
        req.snapshot.set(name, value);
        req.response.set(name, { value, maxAge: options?.maxAge });
      },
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
// A user whose revocation cannot be read (KV unavailable for their keys)
const unknownUsers = new Set<string>();
// Single tokens revoked by hash (a token without a sid: t:<sha256>)
const revokedTokens = new Set<string>();
jest.mock('../token-revocation', () => {
  const status = async (token: string, userId?: string) =>
    (revokedUsers.has(userId ?? '') || revokedTokens.has(token) ? 'revoked' : unknownUsers.has(userId ?? '') ? 'unknown' : 'live');
  return {
    webTokenRevocationStatus: jest.fn(status),
    isWebTokenRevoked: jest.fn(async (token: string, userId?: string) => (await status(token, userId)) === 'revoked'),
  };
});

import { SessionManager, type SessionData } from '../session-manager';
import {
  BROWSER_COOKIE_LIMIT,
  GRANT_MAX_AGE,
  isSessionCookieName,
  LEGACY_RETIRED_COOKIE,
  LEGACY_RETIRED_MAX_AGE,
  readAllRevocableAccounts,
  readSessionValue,
  SESSION_MAX_AGE,
  sessionChunkName,
  splitSessionValue,
  writeSessionValue,
} from '../session-cookie';
import { webTokenRevocationStatus } from '../token-revocation';
import { __resetTokenRefreshStateForTests, rememberRotation } from '../token-refresh';
import { MINUTE, jwt } from './token-fixtures';

/** Starts a request on the browser's cookies as they are now; respond() hands its Set-Cookies to the browser. */
function start<T>(work: () => Promise<T>): { done: Promise<T>; respond: () => void } {
  const req: Request = { snapshot: new Map(browser), response: new Map() };
  const done = current.run(req, work);
  return {
    done,
    respond: () => {
      for (const [name, entry] of req.response) {
        if (entry === null) {
          browser.delete(name);
          browserMaxAge.delete(name);
        } else {
          browser.set(name, entry.value);
          browserMaxAge.set(name, entry.maxAge);
        }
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
  const value = readSessionValue({
    get: name => browser.has(name) ? { value: browser.get(name)! } : undefined,
    getAll: () => Array.from(browser, ([name, value]) => ({ name, value })),
  });
  return value ? (JSON.parse(value) as SessionData) : null;
}

/** Replaces the browser's session cookies with `data` (e.g. state another request saved). */
function storeBrowserSession(data: SessionData) {
  const present = [...browser.keys()].filter(isSessionCookieName);
  browser.clear();
  writeSessionValue({ set: (n: string, v: string) => browser.set(n, v), delete: (n: string) => browser.delete(n) }, JSON.stringify(data), present, false);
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
  browserMaxAge.clear();
  revokedUsers.clear();
  unknownUsers.clear();
  revokedTokens.clear();
  __resetTokenRefreshStateForTests();
  apiRequestServer.mockReset().mockImplementation(async (opts: { url: string }) =>
    opts.url.endsWith('/api/channels/access') ? { success: true, data: [] } : null);
  process.env.Issuer = 'https://auth.example';
});
afterEach(() => {
  global.fetch = originalFetch;
  process.env.Issuer = originalIssuer;
});

describe('a sign-in while an older refresh is in flight', () => {
  it.each(['new', 're-add', 'legacy'])('keeps refreshed A and signed-in B (%s)', async (scenario) => {
    if (scenario === 're-add') {
      await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'oldB');
      await request(() => SessionManager.removeAccount('uB'));
      revokedUsers.clear();
    }
    await signIn('uA', jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rA');
    if (scenario === 'legacy') storeBrowserSession(browserSession()!);
    const fresh = jwt('uA', Date.now(), 15 * MINUTE);
    let entered!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    global.fetch = async () => {
      entered();
      await gate;
      return Response.json({ access_token: fresh, refresh_token: 'rA2', expires_in: 900 });
    };
    const stale = start(() => SessionManager.ensureFreshActiveSession());
    await paused;
    const tokenB = jwt('uB', Date.now(), 15 * MINUTE);
    await signIn('uB', tokenB, 'newB');
    release();
    await stale.done;
    stale.respond();

    expect(browserSession()).toMatchObject({
      activeUserId: 'uB',
      accounts: { uA: { accessToken: fresh, refreshToken: 'rA2' }, uB: { accessToken: tokenB, refreshToken: 'newB' } },
    });
  });
});

describe('concurrent membership changes', () => {
  it.each(['indexed', 'legacy'])('a delayed sign-out of the last observed account preserves a later sign-in (%s)', async (layout) => {
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE), 'rA');
    if (layout === 'legacy') storeBrowserSession(browserSession()!);
    const older = start(() => SessionManager.removeAccount('uA'));
    await older.done;
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    older.respond();
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');
    expect((await request(() => SessionManager.getAllSessions())).map(a => a.userId)).toEqual(['uB']);
  });

  it('a pre-migration legacy refresh landing after sign-out and a new sign-in does not restore the old account', async () => {
    await signIn('uA', jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rA');
    storeBrowserSession(browserSession()!);
    global.fetch = async () => Response.json({
      access_token: jwt('uA', Date.now(), 15 * MINUTE),
      refresh_token: 'rA-rotated',
      expires_in: 900,
    });
    const stale = start(() => SessionManager.ensureFreshActiveSession());
    await stale.done;
    await request(() => SessionManager.removeAccount('uA'));
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    stale.respond();

    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');
  });

  it('a late legacy refresh for the sole account cannot restore it after sign-out even with a sid-less rotation', async () => {
    const oldToken = jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE);
    const rotated = jwt('uA', Date.now(), 15 * MINUTE);
    await signIn('uA', oldToken, 'rA');
    storeBrowserSession(browserSession()!);
    global.fetch = async () => Response.json({ access_token: rotated, refresh_token: 'rA-rotated', expires_in: 900 });
    const stale = start(() => SessionManager.ensureFreshActiveSession());
    await stale.done;

    // Sign out revokes only the original sid-less token hash, not the unrevealed rotation.
    revokedTokens.add(oldToken);
    await request(() => SessionManager.removeAccount('uA'));
    revokedUsers.clear();
    stale.respond();

    expect(browserMaxAge.get(LEGACY_RETIRED_COOKIE)).toBe(LEGACY_RETIRED_MAX_AGE);
    expect(LEGACY_RETIRED_MAX_AGE).toBeGreaterThan(SESSION_MAX_AGE);
    expect(browserSession()).toBeNull();
    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
  });

  it('refreshing B after A rotated does not rewrite or roll back A metadata', async () => {
    await signIn('uB', jwt('uB', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rB');
    await signIn('uA', jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rA');

    // Rotate A first so A's refreshedAt exceeds its meta.lastActivity.
    global.fetch = async () => Response.json({ access_token: jwt('uA', Date.now(), 15 * MINUTE), refresh_token: 'rA2', expires_in: 900 });
    await request(() => SessionManager.refreshAccount('uA'));

    // Start a refresh for B and a concurrent profile update for A from the same snapshot.
    const freshB = jwt('uB', Date.now(), 15 * MINUTE);
    global.fetch = async () => Response.json({ access_token: freshB, refresh_token: 'rB2', expires_in: 900 });
    apiRequestServer.mockImplementation(async (opts: { url: string }) =>
      opts.url.endsWith('/api/profile') ? { profile: { displayName: 'New Name For A' } } : { success: true, data: [] });

    const refreshB = start(() => SessionManager.refreshAccount('uB'));
    const profileA = start(() => SessionManager.loadUserProfile('uA'));
    await Promise.all([refreshB.done, profileA.done]);

    profileA.respond();
    refreshB.respond();

    expect(browserSession()!.accounts.uA.displayName).toBe('New Name For A');
    expect(browserSession()!.accounts.uB.refreshToken).toBe('rB2');
  });

  it('switching back to a legacy account after an indexed account signed in makes the legacy account active', async () => {
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE), 'rA');
    storeBrowserSession(browserSession()!);
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');

    await request(() => SessionManager.setActiveAccount('uA'));
    expect(browserSession()!.activeUserId).toBe('uA');
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uA');

    await request(() => SessionManager.setActiveAccount('uB'));
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');
  });

  it('preserves an overlapping duplicate grant across an ordinary refresh so logout revokes both logins', async () => {
    await signIn('uB', jwt('uB', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rB');
    const login1 = start(() => SessionManager.addAccount(
      { accessToken: jwt('uA', Date.now(), 15 * MINUTE, 'first'), refreshToken: 'rA-1', expiresIn: 900 } as never,
      { id: 'uA', email: 'uA@example.com' } as never,
    ));
    const login2 = start(() => SessionManager.addAccount(
      { accessToken: jwt('uA', Date.now(), 15 * MINUTE, 'second'), refreshToken: 'rA-2', expiresIn: 900 } as never,
      { id: 'uA', email: 'uA@example.com' } as never,
    ));
    await Promise.all([login1.done, login2.done]);
    login1.respond();
    login2.respond();

    // Ordinary refresh of B must not silently discard uA's second grant before logout revokes it.
    global.fetch = async () => Response.json({ access_token: jwt('uB', Date.now(), 15 * MINUTE), refresh_token: 'rB2', expires_in: 900 });
    await request(() => SessionManager.refreshAccount('uB'));

    const revocable = readAllRevocableAccounts({
      get: name => browser.has(name) ? { value: browser.get(name)! } : undefined,
      getAll: () => Array.from(browser, ([name, value]) => ({ name, value })),
    });
    expect(revocable.filter(a => a.userId === 'uA').map(a => a.refreshToken).sort()).toEqual(['rA-1', 'rA-2']);
  });

  it('a missing active credential cookie does not silently promote an unchecked account', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    unknownUsers.add('uB');
    const grantA = [...browser.entries()].find(([k, v]) => k.startsWith('al_ummah_session.g.') && v === 'uA')![0].slice('al_ummah_session.g.'.length);
    browser.delete(`al_ummah_session.account.${grantA}`);

    expect(browserSession()!.activeUserId).toBe('');
    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
  });

  it('sets the legacy tombstone when removing the last legacy account even while indexed B remains', async () => {
    const oldToken = jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE);
    const rotated = jwt('uA', Date.now(), 15 * MINUTE);
    await signIn('uA', oldToken, 'rA');
    storeBrowserSession(browserSession()!);
    global.fetch = async () => Response.json({ access_token: rotated, refresh_token: 'rA-rotated', expires_in: 900 });
    const stale = start(() => SessionManager.ensureFreshActiveSession());
    await stale.done;

    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    revokedTokens.add(oldToken);
    await request(() => SessionManager.removeAccount('uA'));
    expect(browser.get(LEGACY_RETIRED_COOKIE)).toBe('1');
    await request(() => SessionManager.removeAccount('uB'));
    revokedUsers.clear();
    stale.respond();

    expect(browserSession()).toBeNull();
    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
  });

  it('an older duplicate grant cannot hide missing credentials on a newer active grant for the same user', async () => {
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE, 'old'), 'rA-old');
    const oldGrantA = [...browser.entries()].find(([k, v]) => k.startsWith('al_ummah_session.g.') && v === 'uA')!;
    const oldGrantId = oldGrantA[0].slice('al_ummah_session.g.'.length);
    const oldAccountVal = browser.get(`al_ummah_session.account.${oldGrantId}`)!;
    const oldMetaVal = browser.get(`al_ummah_session.meta.${oldGrantId}`)!;

    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    unknownUsers.add('uB');
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE, 'new'), 'rA-new');
    const newGrantId = [...browser.entries()].find(([k, v]) => k.startsWith('al_ummah_session.g.') && v === 'uA')![0].slice('al_ummah_session.g.'.length);

    // Re-insert the older duplicate grant and drop credentials from the newer active grant.
    browser.set(oldGrantA[0], oldGrantA[1]);
    browser.set(`al_ummah_session.account.${oldGrantId}`, oldAccountVal);
    browser.set(`al_ummah_session.meta.${oldGrantId}`, oldMetaVal);
    browser.delete(`al_ummah_session.account.${newGrantId}`);

    expect(browserSession()!.activeUserId).toBe('');
    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
  });

  it('preserves a duplicate legacy grant credentials across an ordinary refresh so logout revokes both logins', async () => {
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE, 'legacy'), 'rA-legacy');
    storeBrowserSession(browserSession()!);
    await signIn('uB', jwt('uB', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rB');
    const legacySnapshot = {
      g: browser.get('al_ummah_session.g.legacy.uA')!,
      agg: browser.get('al_ummah_session')!,
    };
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE, 'indexed'), 'rA-indexed');
    // Simulate overlapping legacy grant surviving alongside the new indexed grant for uA.
    browser.set('al_ummah_session.g.legacy.uA', legacySnapshot.g);
    browser.set('al_ummah_session', legacySnapshot.agg);

    global.fetch = async () => Response.json({ access_token: jwt('uB', Date.now(), 15 * MINUTE), refresh_token: 'rB2', expires_in: 900 });
    await request(() => SessionManager.refreshAccount('uB'));

    const revocable = readAllRevocableAccounts({
      get: name => browser.has(name) ? { value: browser.get(name)! } : undefined,
      getAll: () => Array.from(browser, ([name, value]) => ({ name, value })),
    });
    expect(revocable.filter(a => a.userId === 'uA').map(a => a.refreshToken).sort()).toEqual(['rA-indexed', 'rA-legacy']);
  });

  it('a delayed removal of active A preserves C as active when C signed in meanwhile', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    const removal = start(() => SessionManager.removeAccount('uA'));
    await removal.done;

    await signIn('uC', jwt('uC', Date.now(), 15 * MINUTE), 'rC');
    removal.respond();

    expect(browserSession()?.activeUserId).toBe('uC');
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uC');
    expect((await request(() => SessionManager.getAllSessions())).map(a => a.userId).sort()).toEqual(['uB', 'uC']);
  });

  it('a profile update landing after a token rotation keeps both the rotated token and updated profile', async () => {
    await signIn('uA', jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rA');
    const fresh = jwt('uA', Date.now(), 15 * MINUTE);
    global.fetch = async () => Response.json({ access_token: fresh, refresh_token: 'rA-rotated', expires_in: 900 });
    apiRequestServer.mockImplementation(async (opts: { url: string }) =>
      opts.url.endsWith('/api/profile') ? { profile: { displayName: 'Updated Name' } } : { success: true, data: [] });

    const profileReq = start(() => SessionManager.loadUserProfile('uA'));
    const refreshReq = start(() => SessionManager.refreshAccount('uA'));
    await Promise.all([profileReq.done, refreshReq.done]);

    refreshReq.respond();
    profileReq.respond();

    const saved = browserSession()!.accounts.uA;
    expect(saved.accessToken).toBe(fresh);
    expect(saved.refreshToken).toBe('rA-rotated');
    expect(saved.displayName).toBe('Updated Name');
  });

  it('keeps continuously active users signed in past day 30 because grant cookies outlive payload maxAge', async () => {
    await signIn('uA', jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE), 'rA');
    const grantName = [...browser.keys()].find(k => k.startsWith('al_ummah_session.g.'))!;
    const accountName = [...browser.keys()].find(k => k.startsWith('al_ummah_session.account.'))!;
    const metaName = [...browser.keys()].find(k => k.startsWith('al_ummah_session.meta.'))!;
    expect(browserMaxAge.get(grantName)).toBe(GRANT_MAX_AGE);
    expect(browserMaxAge.get(metaName)).toBe(GRANT_MAX_AGE);
    expect(browserMaxAge.get(accountName)).toBe(SESSION_MAX_AGE);
    expect(GRANT_MAX_AGE).toBeGreaterThan(SESSION_MAX_AGE);

    // Day 29 refresh renews only the 30-day payload without needing to re-emit the grant.
    const fresh = jwt('uA', Date.now(), 15 * MINUTE);
    global.fetch = async () => Response.json({ access_token: fresh, refresh_token: 'rA-day29', expires_in: 900 });
    const day29 = start(() => SessionManager.refreshAccount('uA'));
    await day29.done;
    day29.respond();
    expect(browserMaxAge.get(accountName)).toBe(SESSION_MAX_AGE);
    expect(browserSession()?.accounts.uA.refreshToken).toBe('rA-day29');
  });

  it('a truncated active indexed account does not silently promote an unchecked account or fall back to legacy cookies', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    unknownUsers.add('uB');
    const grantA = [...browser.entries()].find(([k, v]) => k.startsWith('al_ummah_session.g.') && v === 'uA')![0].slice('al_ummah_session.g.'.length);
    browser.set(`al_ummah_session.account.${grantA}`, '{truncated');

    expect(browserSession()!.activeUserId).toBe('');
    expect(await request(() => SessionManager.getActiveSession())).toBeNull();

    // Sole account truncated: readSessionValue stays non-undefined so legacy access_token fallback never runs.
    const grantB = [...browser.entries()].find(([k, v]) => k.startsWith('al_ummah_session.g.') && v === 'uB')![0].slice('al_ummah_session.g.'.length);
    browser.delete(`al_ummah_session.g.${grantB}`);
    browser.delete(`al_ummah_session.account.${grantB}`);
    browser.delete(`al_ummah_session.meta.${grantB}`);
    const raw = readSessionValue({
      get: name => browser.has(name) ? { value: browser.get(name)! } : undefined,
      getAll: () => Array.from(browser, ([name, value]) => ({ name, value })),
    });
    expect(raw).toBeDefined();
    expect(JSON.parse(raw!).accounts).toEqual({});
  });

  it('allows switching, refreshing and removing after two concurrent sign-ins from 9 accounts reach 11', async () => {
    for (let i = 0; i < 9; i++) {
      await signIn(`u${i}`, jwt(`u${i}`, Date.now(), 15 * MINUTE), `r${i}`);
    }
    const signIn9 = start(() => SessionManager.addAccount(
      { accessToken: jwt('u9', Date.now(), 15 * MINUTE), refreshToken: 'r9', expiresIn: 900 } as never,
      { id: 'u9', email: 'u9@example.com' } as never,
    ));
    const signIn10 = start(() => SessionManager.addAccount(
      { accessToken: jwt('u10', Date.now(), 15 * MINUTE), refreshToken: 'r10', expiresIn: 900 } as never,
      { id: 'u10', email: 'u10@example.com' } as never,
    ));
    await Promise.all([signIn9.done, signIn10.done]);
    signIn9.respond();
    signIn10.respond();

    expect(Object.keys(browserSession()!.accounts)).toHaveLength(11);
    await expect(request(() => SessionManager.setActiveAccount('u0'))).resolves.toBeUndefined();
    expect(browserSession()!.activeUserId).toBe('u0');
    await expect(request(() => SessionManager.removeAccount('u10'))).resolves.toBe(true);
    expect(Object.keys(browserSession()!.accounts)).toHaveLength(10);
  });

  it('splits oversized single-account legacy fixtures into valid browser-sized chunks', () => {
    const big = JSON.stringify({
      activeUserId: 'uA',
      activeChannelId: null,
      accounts: {
        uA: {
          userId: 'uA',
          email: 'uA@example.com',
          displayName: 'uA',
          accessToken: 'a'.repeat(1200),
          refreshToken: 'r'.repeat(100),
          channels: Array.from({ length: 20 }, (_, i) => ({
            id: `ch_${i}`,
            userId: 'uA',
            name: `Channel ${i} with a longer display name`,
            avatarUrl: `https://cdn.example/avatars/uA/${i}.webp`,
          })),
          activeChannelId: 'ch_0',
          lastActivity: 1,
        },
      },
    });
    const chunks = splitSessionValue(big);
    expect(chunks.length).toBeGreaterThan(1);
    for (const [i, chunk] of chunks.entries()) {
      const name = sessionChunkName(i);
      expect(`${name}=${encodeURIComponent(chunk)}`.length).toBeLessThanOrEqual(BROWSER_COOKIE_LIMIT);
    }
  });

  it('a truncated legacy cookie does not hide another indexed account', async () => {
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE), 'rA');
    storeBrowserSession(browserSession()!);
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    browser.set('al_ummah_session', '{truncated');

    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');
  });
});

describe('an old login and a later login of the same account', () => {
  it('ignores the pending response for the retired login even if it already rotated a sid-less token', async () => {
    await signInBoth(jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE));
    global.fetch = async () => Response.json({ access_token: jwt('uA', Date.now(), 15 * MINUTE), refresh_token: 'old-rotation', expires_in: 900 });
    const stale = start(() => SessionManager.refreshAccount('uA'));
    await stale.done;
    await request(() => SessionManager.removeAccount('uA'));
    revokedUsers.clear();
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE, 'signed-in-again'), 'new-login');
    stale.respond();
    expect(browserSession()?.accounts.uA.refreshToken).toBe('new-login');
    expect((await request(() => SessionManager.getAllSessions())).map(a => a.userId).sort()).toEqual(['uA', 'uB']);
  });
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
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']); // the retired grant stays retired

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

describe('the revocation list cannot be read for A (KV outage)', () => {
  it('keeps A stored and B usable, but does not switch to A or send its token', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    await request(() => SessionManager.setActiveAccount('uB'));
    unknownUsers.add('uA');
    apiRequestServer.mockClear();

    // Nobody is signed out: A stays in the cookie and the switcher
    expect((await request(() => SessionManager.getAllSessions())).map((a) => a.userId).sort()).toEqual(['uA', 'uB']);
    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uA', 'uB']);
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uB');

    // A is not activated and its token is not sent
    await expect(request(() => SessionManager.setActiveAccount('uA'))).rejects.toThrow('Account not available');
    expect(browserSession()!.activeUserId).toBe('uB');
    expect(await request(() => SessionManager.getValidAccessToken('uA'))).toBeNull();
    expect(await request(() => SessionManager.loadUserChannels('uA'))).toEqual([]);
    await request(() => SessionManager.loadUserProfile('uA'));
    // (B's background profile refresh after the switch may run; nothing goes out as A)
    const sentAs = await Promise.all(apiRequestServer.mock.calls.map(async (call) => ((await (call[1] as () => Promise<{ userId: string }>)()).userId)));
    expect(sentAs).not.toContain('uA');
  });

  it('the active account stays signed in through the outage', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    unknownUsers.add('uA');
    unknownUsers.add('uB');

    const session = await request(() => SessionManager.getActiveSession());
    expect(session?.userId).toBe('uA');
    expect(await request(() => SessionManager.getValidAccessToken('uA'))).toBe(session?.accessToken);
  });
});

describe('a sign-out of a token without a sid (revoked by its hash) and a newer token for it', () => {
  it('a rotation this isolate remembers does not bring the signed-out account back', async () => {
    const tokenA = jwt('uA', Date.now(), 15 * MINUTE);
    await signInBoth(tokenA);
    // Another request here rotated A's tokens; then A signed out, which revoked
    // the token the browser held (its hash), not the rotated one
    rememberRotation('uA', 'rA', { accessToken: jwt('uA', Date.now() + 1000, 15 * MINUTE), refreshToken: 'rA2' });
    revokedTokens.add(tokenA);

    const session = await request(() => SessionManager.getActiveSession());
    expect(session?.userId).toBe('uB');
    expect(session?.availableAccounts.map((a) => a.userId)).toEqual(['uB']);
    expect(await request(() => SessionManager.getValidAccessToken('uA'))).toBeNull();
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
  });

  it('a refresh that answers after the old token was revoked does not keep the account', async () => {
    const staleA = jwt('uA', Date.now() - 14 * MINUTE, 15 * MINUTE);
    await signInBoth(staleA);
    global.fetch = (async () => {
      // The sign-out lands while /token is in flight: the old token's hash is revoked
      revokedTokens.add(staleA);
      return new Response(JSON.stringify({ access_token: jwt('uA', Date.now(), 15 * MINUTE), refresh_token: 'rA2', expires_in: 900 }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(await request(() => SessionManager.ensureFreshActiveSession())).toBeNull();
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
    expect(await request(() => SessionManager.getValidAccessToken('uA'))).toBeNull();
  });

  it('a 401 retry never returns a newer token when the refused one was revoked', async () => {
    const staleA = jwt('uA', Date.now() - 1000, 15 * MINUTE);
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    revokedTokens.add(staleA);
    expect(await request(() => SessionManager.refreshAfterUnauthorized('uA', staleA))).toBeNull();
  });
});

describe('the active account is signed out and the other cannot be checked', () => {
  it('keeps the unchecked account stored but does not make it active', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    revokedUsers.add('uA');
    unknownUsers.add('uB');

    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
    const stored = browserSession()!;
    expect(Object.keys(stored.accounts)).toEqual(['uB']);
    expect(stored.activeUserId).toBe('');
    expect((await request(() => SessionManager.getAllSessions())).map((a) => [a.userId, a.isActive])).toEqual([['uB', false]]);
    expect(await request(() => SessionManager.getValidAccessToken('uB'))).toBeNull();
  });

  it('falls back to a live account, never to the unchecked one before it', async () => {
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    await signIn('uC', jwt('uC', Date.now(), 15 * MINUTE), 'rC');
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE), 'rA');
    revokedUsers.add('uA');
    unknownUsers.add('uB');

    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uC');
    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uB', 'uC']);
    expect(browserSession()!.activeUserId).toBe('uC');
  });
});

describe('the 401 retry for an account that is not active', () => {
  async function retryB() {
    const staleB = jwt('uB', Date.now() - 60_000, 15 * MINUTE);
    return request(() => SessionManager.refreshAfterUnauthorized('uB', staleB));
  }

  it('returns the newer token when it is known live', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    expect(await retryB()).toBe(browserSession()!.accounts.uB.accessToken);
  });

  it('returns no token when its revocation cannot be checked', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    unknownUsers.add('uB');
    expect(await retryB()).toBeNull();
  });

  it('the active account still gets its retry token through the outage', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    unknownUsers.add('uA');
    const staleA = jwt('uA', Date.now() - 60_000, 15 * MINUTE);
    expect(await request(() => SessionManager.refreshAfterUnauthorized('uA', staleA))).toBe(browserSession()!.accounts.uA.accessToken);
  });
});

describe('signing in again while the cookie still holds the old pair', () => {
  it('the new sign-in wins over an old pair with the same iat and a later expiry', async () => {
    const iat = Date.now();
    const oldA = jwt('uA', iat, 30 * MINUTE, 'old');
    const newA = jwt('uA', iat, 15 * MINUTE, 'new');
    await signIn('uA', oldA, 'rA-old');

    await signIn('uA', newA, 'rA-new');

    expect(browserSession()!.accounts.uA.accessToken).toBe(newA);
    expect(browserSession()!.accounts.uA.refreshToken).toBe('rA-new');
  });

  it('the old pair signed out between the read and the write does not drop the new sign-in', async () => {
    const iat = Date.now();
    const oldA = jwt('uA', iat, 30 * MINUTE, 'old');
    const newA = jwt('uA', iat, 15 * MINUTE, 'new');
    await signIn('uA', oldA, 'rA-old');
    revokedTokens.add(oldA);
    // The sign-in's read still sees the old pair live; its write sees it revoked
    (webTokenRevocationStatus as jest.Mock).mockImplementationOnce(async () => 'live');

    await signIn('uA', newA, 'rA-new');

    const stored = browserSession()!;
    expect(stored.accounts.uA?.accessToken).toBe(newA);
    expect(stored.activeUserId).toBe('uA');
    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uA');
  });
});

describe('the active account is signed out and the next one waits for a new sign-in', () => {
  it('falls back to a usable account, not one marked needsSignIn', async () => {
    await signIn('uB', jwt('uB', Date.now(), 15 * MINUTE), 'rB');
    await signIn('uC', jwt('uC', Date.now(), 15 * MINUTE), 'rC');
    await signIn('uA', jwt('uA', Date.now(), 15 * MINUTE), 'rA');
    const saved = browserSession()!;
    saved.accounts.uB.needsSignIn = true;
    storeBrowserSession(saved);
    revokedUsers.add('uA');

    expect((await request(() => SessionManager.getActiveSession()))?.userId).toBe('uC');
    expect(browserSession()!.activeUserId).toBe('uC');
    expect(Object.keys(browserSession()!.accounts).sort()).toEqual(['uB', 'uC']);
  });

  it('makes no account active when the only one left needs a new sign-in', async () => {
    await signInBoth(jwt('uA', Date.now(), 15 * MINUTE));
    const saved = browserSession()!;
    saved.accounts.uB.needsSignIn = true;
    storeBrowserSession(saved);
    revokedUsers.add('uA');

    expect(await request(() => SessionManager.getActiveSession())).toBeNull();
    expect(browserSession()!.activeUserId).toBe('');
    expect(Object.keys(browserSession()!.accounts)).toEqual(['uB']);
  });
});
