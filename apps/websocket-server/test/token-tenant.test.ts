/**
 * A socket authenticates only with a token of its own brand (wiki AUN-TENANTS 3.4); a token from before
 * brands is Al Ummah Now's.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerTestTenant } from '@al-ummah/tenancy';
import { tenantEnv } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { authenticateToken } from '../src/auth.ts';
import { ISSUER, WEB_CLIENT, makeSigner } from './helpers.ts';

const BASE = { Issuer: ISSUER, ALLOWED_CLIENT_IDS: WEB_CLIENT, ENVIRONMENT: 'production', Issuer__TESTBRAND: ISSUER, ALLOWED_CLIENT_IDS__TESTBRAND: WEB_CLIENT };

describe("the token's brand", () => {
  let remove = () => {};
  before(() => { remove = registerTestTenant(testTenant()); });
  after(() => remove());

  it("Al Ummah Now takes its own tokens and those from before brands, another brand only its own", async () => {
    const { getKey, sign } = await makeSigner();
    const as = async (claims: object, tenant: string) => (await authenticateToken(await sign(claims), tenantEnv(BASE, tenant) as typeof BASE, { getKey }))?.sub ?? null;
    assert.equal(await as({}, 'default'), 'user-123');
    assert.equal(await as({ tenant_id: 'default' }, 'default'), 'user-123');
    assert.equal(await as({ tenant_id: 'testbrand' }, 'default'), null);
    assert.equal(await as({ tenant_id: 'testbrand' }, 'testbrand'), 'user-123');
    assert.equal(await as({}, 'testbrand'), null);
    assert.equal(await as({ tenant_id: 'testbrand', properties: { id: 'user-123', tenantId: 'default' } }, 'testbrand'), null);
  });
});
