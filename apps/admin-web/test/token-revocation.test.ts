/**
 * #437, #762: admin-web checks TOKEN_REVOCATIONS in session verification and
 * middleware, and records verified access tokens on sign-out so copied
 * admin_session cookies stop working immediately.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  clearRevocationCache,
  isAdminTokenRevoked,
  revokeVerifiedAccessToken,
  tokenHashKey,
  type RevocationKv,
} from '../src/lib/token-revocation';
import { verifySessionTokens, type VerifyOutcome } from '../src/lib/session-state';
import { refreshSessionMiddleware } from '../src/lib/session-middleware';
import { refreshTokensOf, revokeTokensOnSignOut } from '../src/lib/revoke-on-sign-out';
import { LEGACY_TOKEN_ISSUED_BEFORE_SECONDS } from '../src/lib/token-refresh';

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
  const writes: Array<{ key: string; value: unknown; expirationTtl?: number }> = [];
  const kv: RevocationKv = {
    async get<T>(key: string) {
      return (store.get(key)?.value as T) ?? null;
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      const parsed = JSON.parse(value);
      store.set(key, { value: parsed, expirationTtl: opts?.expirationTtl });
      writes.push({ key, value: parsed, expirationTtl: opts?.expirationTtl });
    },
  };
  return { kv, store, writes };
}

beforeEach(() => clearRevocationCache());

describe('admin-web token revocation (#437, #762)', () => {
  const NOW = 1_800_000_000;
  const NOW_MS = NOW * 1000;
  const admin: VerifyOutcome = { subject: { properties: { id: 'usr_a', email: 'a@example.com', roles: ['Super Admin'] } } };

  it('sign-out records a verified access token in TOKEN_REVOCATIONS and immediately rejects copied cookies', async () => {
    const token = makeJwt({ properties: { id: 'usr_a' }, sid: 'sid_admin', auth_time: NOW - 30, iat: NOW - 30, exp: NOW + 870 });
    const { kv, writes } = fakeKv();

    // Read the token before sign-out
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS }), false);

    const jar = {
      get: (name: string) =>
        name === 'admin_session'
          ? { value: JSON.stringify({ user: { id: 'usr_a' }, accessToken: token, refreshToken: 'user:a:r' }) }
          : undefined,
    };
    await revokeTokensOnSignOut(refreshTokensOf(jar), {
      issuer: 'https://auth.example',
      clientId: 'admin-client',
      fetch: (async () => new Response('{}')) as typeof fetch,
      kv,
      verifyAccessToken: async () => true,
      now: NOW_MS,
    });

    assert.equal(writes.length, 1);
    assert.equal(writes[0].key, 's:sid_admin');

    // Immediately rejected in the same isolate and in a fresh isolate
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS + 100 }), true);
    clearRevocationCache();
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS + 100 }), true);
  });

  it('uses the full session TTL even if the first logout hop has an older token', async () => {
    const claims = { properties: { id: 'usr_a' }, sid: 'sid_shared', auth_time: NOW - 870 };
    const old = makeJwt({ ...claims, iat: NOW - 870, exp: NOW + 30 });
    const fresh = makeJwt({ ...claims, iat: NOW - 30, exp: NOW + 870 });
    const { kv, writes } = fakeKv();

    assert.equal(await revokeVerifiedAccessToken(kv, old, 'single_sign_out', NOW_MS), true);
    assert.equal(await revokeVerifiedAccessToken(kv, fresh, 'single_sign_out', NOW_MS), true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].expirationTtl, 400 * 24 * 60 * 60);
    assert.equal(await isAdminTokenRevoked(fresh, 'usr_a', { kv, now: NOW_MS + 120_000 }), true);
  });

  it('keeps the existing Auth revocation for a session it already covers', async () => {
    const token = makeJwt({ properties: { id: 'usr_a' }, sid: 'sid_keep', auth_time: NOW - 60, exp: NOW + 840 });
    const existing = { v: 1, before: NOW - 1, reason: 'admin_session_terminated' };
    const { kv, writes, store } = fakeKv({ 's:sid_keep': existing });

    assert.equal(await revokeVerifiedAccessToken(kv, token, 'single_sign_out', NOW_MS), true);
    assert.equal(writes.length, 0);
    assert.deepEqual(store.get('s:sid_keep')?.value, existing);
  });

  it('refuses to write to KV when the access token does not verify (forged cookie)', async () => {
    const forged = makeJwt({ properties: { id: 'usr_victim' }, sid: 'sid_victim', auth_time: NOW - 10, exp: NOW + 890 });
    const { kv, writes } = fakeKv();

    await revokeTokensOnSignOut([{ userId: '', accessToken: forged, refreshToken: '' }], {
      issuer: 'https://auth.example',
      kv,
      verifyAccessToken: async () => false,
      now: NOW_MS,
    });

    assert.equal(writes.length, 0);
    assert.equal(await isAdminTokenRevoked(forged, 'usr_victim', { kv, now: NOW_MS }), false);
  });

  it('falls back to t:<sha256> when the access token has no sid claim', async () => {
    const token = makeJwt({ properties: { id: 'usr_a' }, iat: NOW - 10, exp: NOW + 890 });
    const { kv, writes } = fakeKv();

    assert.equal(await revokeVerifiedAccessToken(kv, token, 'single_sign_out', NOW_MS), true);
    assert.equal(writes[0].key, await tokenHashKey(token));
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS }), true);
  });

  it('verifySessionTokens treats a revoked token as signed-out (never tries to refresh)', async () => {
    const fresh = makeJwt({ iat: LEGACY_TOKEN_ISSUED_BEFORE_SECONDS + 60, exp: LEGACY_TOKEN_ISSUED_BEFORE_SECONDS + 960, sid: 'sid_gone' });
    const verdict = await verifySessionTokens(
      { accessToken: fresh, refreshToken: 'r' },
      async () => admin,
      { nowSeconds: LEGACY_TOKEN_ISSUED_BEFORE_SECONDS + 61, isRevoked: async () => true },
    );
    assert.deepEqual(verdict, { kind: 'signed-out' });
  });

  it('refreshSessionMiddleware clears admin_session and redirects to /login when the token is revoked', async () => {
    const token = makeJwt({ properties: { id: 'usr_a' }, sid: 'sid_gone', auth_time: NOW - 60, iat: NOW - 60, exp: NOW + 840 });
    const { kv } = fakeKv();
    // This request path saw the session before another bundle wrote the revocation.
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS - 100 }), false);
    await kv.put!('s:sid_gone', JSON.stringify({ v: 1, before: NOW }));
    const req = new NextRequest('https://admin.qa.alummahnow.net/dashboard', {
      headers: {
        cookie: `admin_session=${encodeURIComponent(JSON.stringify({ user: { id: 'usr_a', email: 'a@example.com', role: 'admin' }, accessToken: token, refreshToken: 'r0' }))}`,
      },
    });
    const response = await refreshSessionMiddleware(req, {
      issuer: 'https://auth.qa.alummahnow.net',
      now: () => NOW_MS,
      verify: async () => { throw new Error("revoked sessions must not refresh"); },
      log: { info: () => {}, warn: () => {} },
      isRevoked: (t) => isAdminTokenRevoked(t, undefined, { kv, now: NOW_MS }),
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), 'https://admin.qa.alummahnow.net/login?return=%2Fdashboard');
    const cleared = response.headers.getSetCookie().find((c) => c.startsWith('admin_session='));
    assert.ok(cleared && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(cleared), cleared);
  });

  it('skips KV put and defers revocation to /token/revoke/defer ONLY when X-Error-Expected: maintenance is set, while bare 503 still writes KV', async () => {
    const token = makeJwt({ properties: { id: 'usr_a' }, sid: 'sid_maint', auth_time: NOW - 30, iat: NOW - 30, exp: NOW + 870 });
    const { kv, writes } = fakeKv();
    const calls: Array<{ url: string; body?: string }> = [];

    const okDeferred = await revokeTokensOnSignOut(
      [{ userId: 'usr_a', accessToken: token, refreshToken: 'user:a:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'admin-client',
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
        }) as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now: NOW_MS,
      },
    );

    assert.equal(okDeferred, true);
    assert.equal(writes.length, 0);
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS }), false);
    assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/token/revoke', '/token/revoke/defer']);
    assert.deepEqual(JSON.parse(calls[1].body!), {
      refresh_tokens: ['user:a:r'],
      access_tokens: [token],
      client_id: 'admin-client',
    });

    // When /token/revoke/defer fails during maintenance, revokeTokensOnSignOut returns false so cookies stay untouched
    const failedDeferred = await revokeTokensOnSignOut(
      [{ userId: 'usr_a', accessToken: token, refreshToken: 'user:a:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'admin-client',
        fetch: (async (url: string | URL | Request) => {
          const target = String(url);
          if (target.endsWith('/token/revoke')) {
            return new Response('Service Unavailable', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
          }
          if (target.endsWith('/token/revoke/defer')) {
            return new Response('Internal Server Error', { status: 500 });
          }
          throw new Error('Unexpected fetch ' + target);
        }) as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now: NOW_MS,
      },
    );
    assert.equal(failedDeferred, false);
    assert.equal(writes.length, 0);

    // Bare 503 without X-Error-Expected: maintenance still writes locally
    const bare503 = await revokeTokensOnSignOut(
      [{ userId: 'usr_a', accessToken: token, refreshToken: 'user:a:r' }],
      {
        issuer: 'https://auth.example',
        clientId: 'admin-client',
        fetch: (async () => new Response('Overloaded', { status: 503 })) as typeof fetch,
        kv,
        verifyAccessToken: async () => true,
        now: NOW_MS,
      },
    );
    assert.equal(bare503, true);
    assert.equal(writes.length, 1);
    assert.equal(await isAdminTokenRevoked(token, 'usr_a', { kv, now: NOW_MS }), true);
  });
});
