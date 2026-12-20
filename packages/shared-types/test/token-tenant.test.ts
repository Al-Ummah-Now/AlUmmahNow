/**
 * A token is taken only on its own brand's requests (wiki AUN-TENANTS 3.4): token-tenant.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeTokenClaims, isTokenOfTenant, tokenTenantOf, withTenantCheck } from '../src/token-tenant.ts';

const jwt = (claims: object) => `e30.${btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.sig`;

test('the brand a token names: tenant_id, then properties.tenantId, then default', () => {
  assert.equal(tokenTenantOf({ tenant_id: 'testbrand' }), 'testbrand');
  assert.equal(tokenTenantOf({ properties: { tenantId: 'testbrand' } }), 'testbrand');
  assert.equal(tokenTenantOf({ tenant_id: 'testbrand', properties: { tenantId: 'testbrand' } }), 'testbrand');
  // From before brands: Al Ummah Now's
  assert.equal(tokenTenantOf({}), 'default');
  assert.equal(tokenTenantOf({ tenant_id: '', properties: null }), 'default');
  // Two different brands: neither
  assert.equal(tokenTenantOf({ tenant_id: 'default', properties: { tenantId: 'testbrand' } }), null);
});

test('a token is of the request brand or not', () => {
  assert.equal(isTokenOfTenant(jwt({ sub: 'u' }), 'default'), true);
  assert.equal(isTokenOfTenant(jwt({ sub: 'u' }), 'testbrand'), false);
  assert.equal(isTokenOfTenant(jwt({ tenant_id: 'testbrand' }), 'testbrand'), true);
  assert.equal(isTokenOfTenant(jwt({ tenant_id: 'testbrand' }), 'default'), false);
  assert.equal(isTokenOfTenant(jwt({ tenant_id: 'default', properties: { tenantId: 'testbrand' } }), 'default'), false);
  assert.equal(isTokenOfTenant('not a token', 'default'), false);
});

test("the client's verify refuses another brand's token, and a refreshed one", async () => {
  const warned: unknown[] = [];
  let brand = 'default';
  const make = (refreshed?: string) => ({
    other: () => 'kept',
    verify: async (_s: unknown, token: string) => (token === 'bad' ? { err: new Error('invalid') } : { subject: { properties: { id: 'u' } }, ...(refreshed ? { tokens: { access: refreshed } } : {}) }),
  });
  const client = withTenantCheck(make(), () => brand, (_m, f) => warned.push(f));
  assert.equal(client.other(), 'kept');
  assert.ok(!('err' in (await client.verify({}, jwt({ tenant_id: 'default' })))));
  assert.ok(!('err' in (await client.verify({}, jwt({})))));
  const refused = (await client.verify({}, jwt({ tenant_id: 'testbrand' }))) as { err?: Error };
  assert.equal(refused.err?.name, 'TokenTenantMismatchError');
  assert.deepEqual(warned, [{ expected: 'default', named: 'testbrand' }]);
  // Failures pass through
  assert.equal(((await client.verify({}, 'bad')) as { err: Error }).err.message, 'invalid');
  // The brand is read on each call
  brand = 'testbrand';
  assert.ok(!('err' in (await client.verify({}, jwt({ tenant_id: 'testbrand' })))));
  // After a refresh, the new token is the one checked
  const refreshing = withTenantCheck(make(jwt({ tenant_id: 'other' })), () => 'testbrand', () => undefined);
  assert.ok('err' in (await refreshing.verify({}, jwt({ tenant_id: 'testbrand' }), { refresh: 'r' })));
});

test('claims are read from base64url, padding or not', () => {
  assert.deepEqual(decodeTokenClaims(jwt({ tenant_id: 'a?b>c' })), { tenant_id: 'a?b>c' });
  assert.equal(decodeTokenClaims('a.W10.b'), null);
});
