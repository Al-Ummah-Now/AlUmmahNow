/**
 * Admin-web takes only tokens of its issuer's brand (wiki AUN-TENANTS 3.4): auth-client.ts wraps the
 * openauth client in withTenantCheck with the brand its Issuer belongs to.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withTenantCheck } from '@al-ummah/shared-types';
import { issuerTenant } from '../src/lib/issuer-tenant';

const jwt = (claims: object = {}) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

test('the brand of an issuer, and none for an unknown one', () => {
  assert.equal(issuerTenant('https://auth.alummahnow.net'), 'default');
  assert.equal(issuerTenant('https://auth.stage.alummahnow.net'), 'default');
  assert.equal(issuerTenant('http://localhost:3301'), 'default');
  assert.equal(issuerTenant('https://auth.unknown-brand.com'), '');
});

test("Al Ummah Now's admin refuses another brand's token, and every token when its issuer has no brand", async () => {
  const client = { verify: async (_subjects: unknown, _token: string) => ({ subject: { type: 'user', properties: { id: 'u' } } }) };
  const ours = withTenantCheck(client, () => issuerTenant('https://auth.alummahnow.net'), () => undefined);
  assert.ok(!('err' in (await ours.verify({}, jwt()))));
  assert.ok('err' in (await ours.verify({}, jwt({ tenant_id: 'testbrand' }))));
  const unknown = withTenantCheck(client, () => issuerTenant('https://auth.unknown-brand.com'), () => undefined);
  assert.ok('err' in (await unknown.verify({}, jwt())));
});
