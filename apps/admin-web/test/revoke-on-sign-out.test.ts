import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { refreshTokensOf, revokeTokensOnSignOut } from '../src/lib/revoke-on-sign-out';

function jar(values: Record<string, string>) {
  return { get: (name: string) => (name in values ? { value: values[name] } : undefined) };
}

describe('admin sign-out revokes the refresh token', () => {
  it('reads the refresh token from admin_session and the legacy cookie, once each', () => {
    const session = JSON.stringify({ user: {}, accessToken: 'a', refreshToken: 'user:1:r' });
    assert.deepEqual(refreshTokensOf(jar({ admin_session: session })).map((t) => t.refreshToken), ['user:1:r']);
    assert.deepEqual(
      refreshTokensOf(jar({ admin_session: session, refresh_token: 'user:1:legacy' })).map((t) => t.refreshToken),
      ['user:1:r', 'user:1:legacy'],
    );
    assert.deepEqual(refreshTokensOf(jar({ admin_session: session, refresh_token: 'user:1:r' })).length, 1);
    assert.deepEqual(refreshTokensOf(jar({ admin_session: 'not json' })), []);
  });

  it("posts the token to the issuer's /token/revoke with admin's client id", async () => {
    const calls: Array<{ url: string; body: URLSearchParams }> = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: new URLSearchParams(String(init?.body)) });
      return new Response('{}');
    }) as typeof fetch;
    await revokeTokensOnSignOut([{ userId: '', refreshToken: 'user:1:r' }], { issuer: 'https://auth.example', clientId: 'admin-client', fetch: fetcher });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://auth.example/token/revoke');
    assert.equal(calls[0].body.get('token'), 'user:1:r');
    assert.equal(calls[0].body.get('client_id'), 'admin-client');
  });

  it('never blocks sign-out when the issuer fails', async () => {
    const failing = (async () => {
      throw new Error('down');
    }) as typeof fetch;
    const ok = await revokeTokensOnSignOut([{ userId: '', refreshToken: 'user:1:r' }], { issuer: 'https://auth.example', fetch: failing });
    assert.equal(ok, true);
  });

  it('returns 503 maintenance and leaves cookies untouched on /api/logout and /api/auth/logout when defer returns 500', async () => {
    const { NextRequest } = await import('next/server');
    const { POST } = await import('../src/app/api/logout/route');
    const { GET } = await import('../src/app/api/auth/logout/route');
    const originalFetch = globalThis.fetch;
    const originalIssuer = process.env.Issuer;
    process.env.Issuer = 'https://auth.example';
    globalThis.fetch = (async (url: string | URL | Request) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith('/token/revoke')) {
        return new Response('Service Unavailable', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
      }
      if (pathname.endsWith('/token/revoke/defer')) {
        return new Response('Internal Server Error', { status: 500 });
      }
      throw new Error(`Unexpected fetch ${pathname}`);
    }) as typeof fetch;
    try {
      const sessionCookie = `admin_session=${encodeURIComponent(JSON.stringify({ user: {}, accessToken: 'a', refreshToken: 'user:1:r' }))}`;
      const postRes = await POST(new NextRequest('https://admin.example/api/logout', { method: 'POST', headers: { cookie: sessionCookie } }));
      assert.equal(postRes.status, 503);
      assert.equal(postRes.headers.get('Retry-After'), '120');
      assert.equal(postRes.headers.get('Cache-Control'), 'no-store');
      assert.equal(((await postRes.json()) as { code?: string }).code, 'maintenance');
      assert.deepEqual(postRes.headers.getSetCookie(), []);

      const postJsonRes = await POST(
        new NextRequest('https://admin.example/api/logout', {
          method: 'POST',
          headers: { cookie: sessionCookie, Accept: 'application/json' },
        }),
      );
      assert.equal(postJsonRes.status, 503);
      assert.deepEqual(postJsonRes.headers.getSetCookie(), []);

      const getRes = await GET(new NextRequest('https://admin.example/api/auth/logout', { headers: { cookie: sessionCookie } }));
      assert.equal(getRes.status, 503);
      assert.equal(getRes.headers.get('Retry-After'), '120');
      assert.equal(getRes.headers.get('Cache-Control'), 'no-store');
      assert.equal(((await getRes.json()) as { code?: string }).code, 'maintenance');
      assert.deepEqual(getRes.headers.getSetCookie(), []);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalIssuer === undefined) delete process.env.Issuer;
      else process.env.Issuer = originalIssuer;
    }
  });

  it('provides localized en/ar sign-out maintenance and failure messages for admin-web', async () => {
    const { default: en } = await import('../src/i18n/messages/en');
    const { default: ar } = await import('../src/i18n/messages/ar');
    assert.match(en.accounts.signOutMaintenance, /We’re doing maintenance; try signing out again in a few minutes/);
    assert.ok(ar.accounts.signOutMaintenance.trim().length > 0);
    assert.match(en.accounts.signOutFailed, /Could not sign out/);
    assert.ok(ar.accounts.signOutFailed.trim().length > 0);
  });

  it('distinguishes 503 maintenance from other failures in auth-accounts helpers', async () => {
    const { isMaintenanceResponse, removeAuthAccountOutcome } = await import('../src/lib/auth-accounts');
    const maint = new Response('{}', { status: 503, headers: { 'X-Error-Expected': 'maintenance' } });
    const bare503 = new Response('{}', { status: 503 });
    const err500 = new Response('{}', { status: 500 });
    assert.equal(isMaintenanceResponse(maint), true);
    assert.equal(isMaintenanceResponse(bare503), false);
    assert.equal(isMaintenanceResponse(err500), false);
    assert.equal(await removeAuthAccountOutcome('https://auth.example', 'u1', (async () => maint) as typeof fetch), 'maintenance');
    assert.equal(await removeAuthAccountOutcome('https://auth.example', 'u1', (async () => bare503) as typeof fetch), 'error');
    assert.equal(await removeAuthAccountOutcome('https://auth.example', 'u1', (async () => err500) as typeof fetch), 'error');
    assert.equal(await removeAuthAccountOutcome('https://auth.example', 'u1', (async () => new Response('{}', { status: 200 })) as typeof fetch), 'ok');
  });
});
