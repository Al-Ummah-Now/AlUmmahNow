/**
 * The gateway takes a token only on its own brand's requests (wiki AUN-TENANTS 3.4): a token from before
 * brands is Al Ummah Now's, and another brand's is refused like an invalid one.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerTestTenant } from '@al-ummah/tenancy';
import { tenantEnv } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { checkToken, verifiedUserId } from '../src/auth/token';
import { ISSUER, RESOURCE, makeEnv, resetAll, token } from './helpers';

const ask = (t: string) => new Request(`${RESOURCE}`, { headers: { Authorization: `Bearer ${t}` } });

describe("the token's brand", () => {
	let remove = () => {};
	before(() => { remove = registerTestTenant(testTenant()); });
	after(() => remove());
	beforeEach(() => resetAll());

	const env = (tenant: string) => {
		const base = makeEnv();
		const suffixed = Object.fromEntries(Object.entries(base).filter(([k]) => k !== 'kv').map(([k, v]) => [`${k}__TESTBRAND`, v]));
		return tenantEnv({ ...base, ...suffixed } as typeof base, tenant);
	};

	it("Al Ummah Now takes its own tokens and those from before brands, not another brand's", async () => {
		assert.equal((await checkToken(ask(token()), env('default'))).ok, true);
		assert.equal((await checkToken(ask(token({ tenant_id: 'default' })), env('default'))).ok, true);
		assert.deepEqual(await checkToken(ask(token({ tenant_id: 'testbrand' })), env('default')), { ok: false, reason: 'invalid' });
	});

	it('another brand takes only its own', async () => {
		assert.equal((await checkToken(ask(token({ tenant_id: 'testbrand' })), env('testbrand'))).ok, true);
		assert.deepEqual(await checkToken(ask(token()), env('testbrand')), { ok: false, reason: 'invalid' });
	});

	it("the connect check's own token too", async () => {
		assert.equal(await verifiedUserId(env('default'), token()), 'usr_1');
		assert.equal(await verifiedUserId(env('default'), token({ tenant_id: 'testbrand' })), null);
		assert.equal(await verifiedUserId({ OPENAUTH_ISSUER: ISSUER }, token({ tenant_id: 'testbrand' })), null);
	});
});
