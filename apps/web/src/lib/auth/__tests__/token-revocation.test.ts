/**
 * @jest-environment node
 *
 * #437, #762: apps/web checks TOKEN_REVOCATIONS on session reads and middleware,
 * and records verified access tokens on sign-out so copied session cookies stop
 * working immediately across web and APIs.
 */
jest.mock('@/lib/logger-server', () => ({ logger: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

import { readSessionValue } from '../session-cookie';
import { NextRequest } from 'next/server';
import {
  CACHE_MS,
  clearRevocationCache,
  isTokenRevoked,
  isWebTokenRevoked,
  revokeVerifiedAccessToken,
  webTokenRevocationStatus,
  tokenHashKey,
  type RevocationKv,
} from '../token-revocation';
import { revokeTokensOnSignOut } from '../revoke-on-sign-out';
import { refreshSessionCookie } from '../middleware-refresh';
import { __resetTokenRefreshStateForTests, rememberRotation } from '../token-refresh';

function b64url(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString('base64url');
}

function makeJwt(claims: Record<string, unknown>): string {
  return `${b64url({ alg: 'ES256', typ: 'JWT' })}.${b64url({ mode: 'access', type: 'user', ...claims })}.sig`;
}

function fakeKv(initial: Record<string, unknown> = {}) {
  const store = new Map<string, { value: unknown; expirationTtl?: number }>(
    Object.entries(initial).map(([k, v]) => [k, { value: v }]),
  );
  const reads: string[] = [];
  const writes: Array<{ key: string; value: unknown; expirationTtl?: number }> = [];
  const kv: RevocationKv = {
    async get<T>(key: string) {
      reads.push(key);
      return (store.get(key)?.value as T) ?? null;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      const parsed = JSON.parse(value);
      store.set(key, { value: parsed, expirationTtl: opts?.expirationTtl });
      writes.push({ key, value: parsed, expirationTtl: opts?.expirationTtl });
    },
  };
  return { kv, store, reads, writes };
}

beforeEach(() => clearRevocationCache());

describe('web token revocation (#437, #762)', () => {
  it('revokes a verified access token with sid on sign-out and rejects a copied cookie immediately', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'usr_1' }, sid: 'sid_abc', auth_time: nowS - 30, iat: nowS - 30, exp: nowS + 870 });
    const { kv, writes } = fakeKv();

    // Read the token before sign-out to simulate a signed-in page load.
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now })).toBe(false);

    // Sign out revokes the verified access token
    await revokeTokensOnSignOut(
      [{ userId: 'usr_1', accessToken: token, refreshToken: 'user:1:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'web-client',
        fetch: (async () => new Response('{}')) as unknown as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now,
      },
    );

    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe('s:sid_abc');
    expect(writes[0].expirationTtl).toBe(400 * 24 * 60 * 60);

    // Immediately rejected in the same isolate (no waiting for CACHE_MS)
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now: now + 100 })).toBe(true);

    // And rejected in a fresh isolate reading from KV
    clearRevocationCache();
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now: now + 100 })).toBe(true);

    // Another device of the same user (different sid) still works
    const otherDevice = makeJwt({ properties: { id: 'usr_1' }, sid: 'sid_other', auth_time: nowS - 30, iat: nowS - 30, exp: nowS + 870 });
    expect(await isWebTokenRevoked(otherDevice, 'usr_1', { kv, now: now + 100 })).toBe(false);
  });

  it('falls back to t:<sha256> when a signed-out token has no sid claim', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'usr_1' }, iat: nowS - 10, exp: nowS + 890 });
    const { kv, writes } = fakeKv();

    expect(await revokeVerifiedAccessToken(kv, token, 'single_sign_out', now)).toBe(true);
    expect(writes[0].key).toBe(await tokenHashKey(token));
    expect(writes[0].key).not.toContain(token);
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now })).toBe(true);
  });

  it('refuses to write to KV when the access token signature does not verify (forged cookie protection)', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const forged = makeJwt({ properties: { id: 'usr_victim' }, sid: 'sid_victim', auth_time: nowS - 10, exp: nowS + 890 });
    const { kv, writes } = fakeKv();

    await revokeTokensOnSignOut(
      [{ userId: 'usr_victim', accessToken: forged, refreshToken: '' }],
      { issuer: 'https://auth.example', kv, verifyAccessToken: async () => false, now },
    );

    expect(writes).toHaveLength(0);
    expect(await isWebTokenRevoked(forged, 'usr_victim', { kv, now })).toBe(false);
  });

  it('keeps a shared session revoked when a second app signs out with an older token', async () => {
    const now = 1_800_000_000_000;
    const nowS = now / 1000;
    const claims = { properties: { id: 'usr_1' }, sid: 'sid_shared', auth_time: nowS - 870 };
    const fresh = makeJwt({ ...claims, iat: nowS - 30, exp: nowS + 870 });
    const old = makeJwt({ ...claims, iat: nowS - 870, exp: nowS + 30 });
    const { kv, writes, store } = fakeKv();

    expect(await revokeVerifiedAccessToken(kv, fresh, 'single_sign_out', now)).toBe(true);
    expect(await revokeVerifiedAccessToken(kv, old, 'single_sign_out', now + 1000)).toBe(true);
    const saved = store.get('s:sid_shared');
    expect(saved?.value).toMatchObject({ before: nowS + 1 });
    expect(saved?.expirationTtl).toBe(writes[0].expirationTtl);
    expect(saved?.expirationTtl).toBe(400 * 24 * 60 * 60);
  });

  it('preserves an Auth cutoff that already covers the sign-in even if it predates this logout', async () => {
    const now = 1_800_000_000_000;
    const nowS = now / 1000;
    const token = makeJwt({ properties: { id: 'usr_1' }, sid: 'sid_keep', auth_time: nowS - 100, exp: nowS + 800 });
    const { kv, writes } = fakeKv({ 's:sid_keep': { v: 1, before: nowS - 1, reason: 'admin_session_terminated' } });

    expect(await revokeVerifiedAccessToken(kv, token, 'single_sign_out', now)).toBe(true);
    expect(writes).toHaveLength(0);
    expect(await isTokenRevoked(kv, { userId: 'usr_1', sid: 'sid_keep', authTime: nowS - 100 }, now)).toBe(true);
  });

  it('caches user-wide revocations for CACHE_MS and rereads session misses', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'usr_del' }, sid: 'sid_1', auth_time: nowS - 60, exp: nowS + 840 });
    const { kv, reads } = fakeKv({ 'u:usr_del': { v: 1, before: nowS - 10 } });

    expect(await isWebTokenRevoked(token, 'usr_del', { kv, now })).toBe(true);
    expect(await isWebTokenRevoked(token, 'usr_del', { kv, now: now + 2000 })).toBe(true);
    expect(reads.sort()).toEqual(['s:sid_1', 's:sid_1', 'u:usr_del']);

    // After CACHE_MS it reads KV again
    await isWebTokenRevoked(token, 'usr_del', { kv, now: now + CACHE_MS + 1 });
    expect(reads.sort()).toEqual(['s:sid_1', 's:sid_1', 's:sid_1', 'u:usr_del', 'u:usr_del']);
  });

  it('middleware neither refreshes nor rewrites a revoked session cookie', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'u1' }, sid: 'sid_revoked', auth_time: nowS - 30, iat: nowS - 30, exp: nowS + 870 });
    const { kv } = fakeKv({ 's:sid_revoked': { v: 1, before: nowS } });
    const fetchCalls: string[] = [];
    const cookieVal = JSON.stringify({
      activeUserId: 'u1',
      activeChannelId: null,
      accounts: {
        u1: { userId: 'u1', email: 'u1@example.com', displayName: 'u1', accessToken: token, refreshToken: 'r1', channels: [], activeChannelId: null, lastActivity: 1 },
      },
    });
    const req = new NextRequest('https://web.example/en/studio', {
      headers: { cookie: `al_ummah_session=${encodeURIComponent(cookieVal)}` },
    });

    const updated = await refreshSessionCookie(req, {
      issuer: 'https://auth.example',
      fetchImpl: (async (u: string | URL | Request) => { fetchCalls.push(String(u)); return new Response('{}'); }) as unknown as typeof fetch,
      now: () => now,
      revocationKv: kv,
    });

    expect(fetchCalls).toHaveLength(0);
    // Not written back: the request's cookie may predate a sign-out (it would undo it)
    expect(updated).toBeNull();
  });

  describe('a revocation list lookup that fails', () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'usr_k' }, sid: 'sid_k', client_id: 'web-client', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
    const cutoff = { v: 1, before: nowS, reason: 'single_sign_out' };
    const keys = { user: 'u:usr_k', session: 's:sid_k', client: 'c:usr_k:web-client' } as const;
    type Part = keyof typeof keys;

    /** KV where `revoked` parts hold a cutoff and `failing` parts throw. */
    function kvWith(revoked: Part[], failing: Part[]): RevocationKv {
      return {
        async get<T>(key: string) {
          const part = (Object.keys(keys) as Part[]).find((p) => keys[p] === key);
          if (part && failing.includes(part)) throw new Error('KV unavailable');
          return (part && revoked.includes(part) ? cutoff : null) as T | null;
        },
      };
    }

    const parts: Part[] = ['user', 'session', 'client'];
    it.each(parts.flatMap((hit) => {
      const rest = parts.filter((p) => p !== hit);
      return [[hit, [rest[0]]], [hit, [rest[1]]], [hit, rest]] as Array<[Part, Part[]]>;
    }))('a cutoff under %s is still found when %j fail', async (hit, failing) => {
      const kv = kvWith([hit], failing);
      expect(await webTokenRevocationStatus(token, 'usr_k', { kv, now })).toBe('revoked');
      expect(await isWebTokenRevoked(token, 'usr_k', { kv, now })).toBe(true);
    });

    it.each([[['user']], [['session']], [['client']], [['user', 'session', 'client']]] as Array<[Part[]]>)(
      'no cutoff found and %j fail: unknown (and not revoked, so nobody is signed out)', async (failing) => {
        const kv = kvWith([], failing);
        expect(await webTokenRevocationStatus(token, 'usr_k', { kv, now })).toBe('unknown');
        expect(await isWebTokenRevoked(token, 'usr_k', { kv, now })).toBe(false);
      });

    it('every lookup answered with no cutoff: live; no KV binding: live', async () => {
      expect(await webTokenRevocationStatus(token, 'usr_k', { kv: kvWith([], []), now })).toBe('live');
      expect(await webTokenRevocationStatus(token, 'usr_k', { kv: null, now })).toBe('live');
    });
  });

  describe('middleware with a signed-out account in a two-account cookie', () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const account = (id: string, accessToken: string, refreshToken: string) => ({
      userId: id, email: `${id}@example.com`, displayName: id, accessToken, refreshToken, channels: [], activeChannelId: null, lastActivity: 1,
    });
    const requestFor = (value: unknown) => new NextRequest('https://web.example/en', {
      headers: { cookie: `al_ummah_session=${encodeURIComponent(JSON.stringify(value))}` },
    });
    afterEach(() => __resetTokenRefreshStateForTests());

    it.each([
      ['a successful refresh', { status: 200, body: () => ({ access_token: makeJwt({ properties: { id: 'uA' }, sid: 'sid_a_flight', auth_time: nowS - 870, iat: nowS, exp: nowS + 900 }), refresh_token: 'rA2', expires_in: 900 }) }],
      ['a rejected refresh', { status: 400, body: () => ({ error: 'invalid_grant' }) }],
    ])('A signed out while /token is in flight: %s writes nothing', async (_label, answer) => {
      const staleA = makeJwt({ properties: { id: 'uA' }, sid: 'sid_a_flight', auth_time: nowS - 870, iat: nowS - 870, exp: nowS + 30 });
      const tokenB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_flight', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const { kv, store } = fakeKv();

      const updated = await refreshSessionCookie(
        requestFor({ activeUserId: 'uA', activeChannelId: null, accounts: { uA: account('uA', staleA, 'rA'), uB: account('uB', tokenB, 'rB') } }),
        {
          issuer: 'https://auth.example',
          fetchImpl: (async () => {
            // The sign-out of A lands while the refresh is in flight
            store.set('s:sid_a_flight', { value: { v: 1, before: nowS, reason: 'single_sign_out' } });
            return new Response(JSON.stringify(answer.body()), { status: answer.status });
          }) as unknown as typeof fetch,
          now: () => now,
          revocationKv: kv,
        },
      );

      expect(updated).toBeNull();
    });

    it('an active account already marked needsSignIn and revoked is not written back with a cached rotation of B', async () => {
      const tokenA = makeJwt({ properties: { id: 'uA' }, sid: 'sid_a_flag', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const tokenB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_flag', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const rotatedB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_flag', auth_time: nowS - 60, iat: nowS - 5, exp: nowS + 895 });
      rememberRotation('uB', 'rB', { accessToken: rotatedB, refreshToken: 'rB2' }, now);
      const { kv } = fakeKv({ 's:sid_a_flag': { v: 1, before: nowS, reason: 'single_sign_out' } });

      const updated = await refreshSessionCookie(
        requestFor({ activeUserId: 'uA', activeChannelId: null, accounts: { uA: { ...account('uA', tokenA, 'rA'), needsSignIn: true }, uB: account('uB', tokenB, 'rB') } }),
        { issuer: 'https://auth.example', fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch, now: () => now, revocationKv: kv },
      );

      expect(updated).toBeNull();
    });

    it('returns null for a revoked active account even when a cached rotation changed another account', async () => {
      const tokenA = makeJwt({ properties: { id: 'uA' }, sid: 'sid_a_out', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const tokenB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_live', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const rotatedB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_live', auth_time: nowS - 60, iat: nowS - 5, exp: nowS + 895 });
      // Another request in this isolate already rotated B's refresh token
      rememberRotation('uB', 'rB', { accessToken: rotatedB, refreshToken: 'rB2' }, now);
      const { kv } = fakeKv({ 's:sid_a_out': { v: 1, before: nowS, reason: 'single_sign_out' } });
      const fetchCalls: string[] = [];

      const updated = await refreshSessionCookie(
        requestFor({ activeUserId: 'uA', activeChannelId: null, accounts: { uA: account('uA', tokenA, 'rA'), uB: account('uB', tokenB, 'rB') } }),
        {
          issuer: 'https://auth.example',
          fetchImpl: (async (u: string | URL | Request) => { fetchCalls.push(String(u)); return new Response('{}'); }) as unknown as typeof fetch,
          now: () => now,
          revocationKv: kv,
        },
      );

      expect(fetchCalls).toHaveLength(0);
      expect(updated).toBeNull();
    });

    it('drops a revoked account from the cookie it writes after refreshing the active one', async () => {
      const tokenA = makeJwt({ properties: { id: 'uA' }, sid: 'sid_a_gone', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const staleB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_ok', auth_time: nowS - 870, iat: nowS - 870, exp: nowS + 30 });
      const freshB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_ok', auth_time: nowS - 870, iat: nowS, exp: nowS + 900 });
      const { kv } = fakeKv({ 's:sid_a_gone': { v: 1, before: nowS, reason: 'single_sign_out' } });

      const request = requestFor({ activeUserId: 'uB', activeChannelId: null, accounts: { uA: account('uA', tokenA, 'rA'), uB: account('uB', staleB, 'rB') } });
      const updated = await refreshSessionCookie(
        request,
        {
          issuer: 'https://auth.example',
          fetchImpl: (async () => new Response(JSON.stringify({ access_token: freshB, refresh_token: 'rB2', expires_in: 900 }), { status: 200 })) as unknown as typeof fetch,
          now: () => now,
          revocationKv: kv,
        },
      );

      expect(updated).not.toBeNull();
      const written = JSON.parse(readSessionValue(request.cookies)!);
      expect(Object.keys(written.accounts)).toEqual(['uB']);
      expect(written.accounts.uB).toMatchObject({ accessToken: freshB, refreshToken: 'rB2' });
      expect(written.activeUserId).toBe('uB');
    });

    // A token without a sid is revoked by its own hash: a rotation this isolate
    // already applied (a new token, a new hash) must not hide that sign-out
    it('a rotation of a sid-less active token does not hide its sign-out (both generations are checked)', async () => {
      const tokenA = makeJwt({ properties: { id: 'uA' }, auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const rotatedA = makeJwt({ properties: { id: 'uA' }, auth_time: nowS - 60, iat: nowS - 5, exp: nowS + 895 });
      const tokenB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_gen', auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      rememberRotation('uA', 'rA', { accessToken: rotatedA, refreshToken: 'rA2' }, now);
      const { kv } = fakeKv({ [await tokenHashKey(tokenA)]: { v: 1, before: nowS, reason: 'single_sign_out' } });
      const fetchCalls: string[] = [];

      const updated = await refreshSessionCookie(
        requestFor({ activeUserId: 'uA', activeChannelId: null, accounts: { uA: account('uA', tokenA, 'rA'), uB: account('uB', tokenB, 'rB') } }),
        {
          issuer: 'https://auth.example',
          fetchImpl: (async (u: string | URL | Request) => { fetchCalls.push(String(u)); return new Response('{}'); }) as unknown as typeof fetch,
          now: () => now,
          revocationKv: kv,
        },
      );

      expect(fetchCalls).toHaveLength(0);
      expect(updated).toBeNull();
    });

    it('drops an inactive account whose sid-less read token is revoked even after a cached rotation replaced it', async () => {
      const tokenA = makeJwt({ properties: { id: 'uA' }, auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 840 });
      const rotatedA = makeJwt({ properties: { id: 'uA' }, auth_time: nowS - 60, iat: nowS - 5, exp: nowS + 895 });
      const staleB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_gen2', auth_time: nowS - 870, iat: nowS - 870, exp: nowS + 30 });
      const freshB = makeJwt({ properties: { id: 'uB' }, sid: 'sid_b_gen2', auth_time: nowS - 870, iat: nowS, exp: nowS + 900 });
      rememberRotation('uA', 'rA', { accessToken: rotatedA, refreshToken: 'rA2' }, now);
      const { kv } = fakeKv({ [await tokenHashKey(tokenA)]: { v: 1, before: nowS, reason: 'single_sign_out' } });

      const request = requestFor({ activeUserId: 'uB', activeChannelId: null, accounts: { uA: account('uA', tokenA, 'rA'), uB: account('uB', staleB, 'rB') } });
      const updated = await refreshSessionCookie(
        request,
        {
          issuer: 'https://auth.example',
          fetchImpl: (async () => new Response(JSON.stringify({ access_token: freshB, refresh_token: 'rB2', expires_in: 900 }), { status: 200 })) as unknown as typeof fetch,
          now: () => now,
          revocationKv: kv,
        },
      );

      expect(updated).not.toBeNull();
      expect(Object.keys(JSON.parse(readSessionValue(request.cookies)!).accounts)).toEqual(['uB']);
    });
  });

  it('skips KV put and defers revocation to /token/revoke/defer ONLY when X-Error-Expected: maintenance is set, while bare 503 still writes KV', async () => {
    const now = 1_800_000_000_000;
    const nowS = Math.floor(now / 1000);
    const token = makeJwt({ properties: { id: 'usr_1' }, sid: 'sid_maint', auth_time: nowS - 30, iat: nowS - 30, exp: nowS + 870 });
    const { kv, writes } = fakeKv();
    const calls: Array<{ url: string; body?: string }> = [];

    // 1. Freeze active: /token/revoke responds 503 with X-Error-Expected: maintenance -> skip KV write and defer to Auth
    const okDeferred = await revokeTokensOnSignOut(
      [{ userId: 'usr_1', accessToken: token, refreshToken: 'user:1:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'web-client',
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const target = String(url);
          calls.push({ url: target, body: init?.body ? String(init.body) : undefined });
          if (target.endsWith('/token/revoke')) {
            return new Response('Service Unavailable', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
          }
          if (target.endsWith('/token/revoke/defer')) {
            return new Response(JSON.stringify({ ok: true, deferred: true }), { status: 202 });
          }
          throw new Error('Unexpected fetch ' + target);
        }) as unknown as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now,
      },
    );

    expect(okDeferred).toBe(true);
    expect(writes).toHaveLength(0);
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now })).toBe(false);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/token/revoke', '/token/revoke/defer']);
    expect(JSON.parse(calls[1].body!)).toEqual({
      refresh_tokens: ['user:1:r'],
      access_tokens: [token],
      client_id: 'web-client',
    });

    // 2. Freeze active AND /token/revoke/defer fails with 500 -> returns false so caller keeps cookies & answers 503
    const failedDeferred = await revokeTokensOnSignOut(
      [{ userId: 'usr_1', accessToken: token, refreshToken: 'user:1:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'web-client',
        fetch: (async (url: string | URL | Request) => {
          const target = String(url);
          if (target.endsWith('/token/revoke')) {
            return new Response('Service Unavailable', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
          }
          if (target.endsWith('/token/revoke/defer')) {
            return new Response('Internal Server Error', { status: 500 });
          }
          throw new Error('Unexpected fetch ' + target);
        }) as unknown as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now,
      },
    );
    expect(failedDeferred).toBe(false);
    expect(writes).toHaveLength(0);

    // 3. Bare 503 WITHOUT X-Error-Expected: maintenance -> NOT treated as maintenance; still writes to KV locally
    calls.length = 0;
    const bare503 = await revokeTokensOnSignOut(
      [{ userId: 'usr_1', accessToken: token, refreshToken: 'user:1:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'web-client',
        fetch: (async () => new Response('Bad Gateway / Overloaded', { status: 503 })) as unknown as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now,
      },
    );
    expect(bare503).toBe(true);
    expect(writes).toHaveLength(1);
    expect(await isWebTokenRevoked(token, 'usr_1', { kv, now })).toBe(true);
  });
});
