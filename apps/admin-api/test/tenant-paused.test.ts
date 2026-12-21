/** A paused brand's admin API (wiki AUN-TENANTS 4): open to a platform admin, a 503 to everyone else. */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { __resetClientForTests } from '../src/lib/openauth-client';

const ISSUER = 'https://auth.testbrand.test';
const env = { Issuer__TESTBRAND: ISSUER, ClientId__TESTBRAND: 'admin-testbrand', AUD_MODE: 'off' };

describe('a paused brand\'s admin API', () => {
	let remove = () => {};
	let realFetch: typeof fetch;
	let sign: (roles: string[], key?: 'good' | 'forged') => Promise<string>;
	before(() => { remove = registerTestTenant(testTenant('paused')); });
	after(() => remove());
	beforeEach(async () => {
		runWithTenant('testbrand', __resetClientForTests);
		const good = await generateKeyPair('ES256');
		const forged = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(good.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (roles, key = 'good') =>
			new SignJWT({ mode: 'access', type: 'user', tenant_id: 'testbrand', properties: { id: 'usr_1', email: 'a@example.com', roles } })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' })
				.setIssuer(ISSUER)
				.setAudience('admin-testbrand')
				.setSubject('user:usr_1')
				.setIssuedAt()
				.setExpirationTime('15m')
				.sign(key === 'good' ? good.privateKey : forged.privateKey);
		realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			if (url.pathname === '/.well-known/oauth-authorization-server') return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
			if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
	});
	afterEach(() => { globalThis.fetch = realFetch; });

	const ask = async (token?: string) => {
		const { default: worker } = await import('../src/index');
		const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
		const res = await worker.fetch(new Request('https://admin-api.testbrand.test/api/no-such-route', { headers }), env as never, { waitUntil: () => undefined, passThroughOnException: () => undefined } as never);
		return { status: res.status, text: await res.text() };
	};

	it('a platform admin gets through', async () => {
		const res = await ask(await sign(['Super Admin', 'Platform Admin']));
		assert.notEqual(res.status, 503, res.text);
	});

	it('the brand\'s own admins, a forged token and no token get the 503', async () => {
		for (const token of [await sign(['Super Admin']), await sign(['Platform Admin'], 'forged'), undefined]) {
			assert.deepEqual(await ask(token), { status: 503, text: 'Service Unavailable' });
		}
	});
});
