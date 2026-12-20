/**
 * A token is taken only on its own brand's requests (wiki AUN-TENANTS 3.4): after the signature, issuer and
 * audience, the token's `tenant_id` must be the request's tenant. A token from before brands is Al Ummah Now's.
 */
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { FIRST_PARTY_CLIENT_IDS } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { tenantEnv } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { authMiddleware } from '../src/middleware/auth';
import { __resetClientForTests } from '../src/lib/openauth-client';
import { logger } from '../src/lib/logger';

const ISSUER = 'https://auth.qa.alummahnow.net';
const CLIENT = FIRST_PARTY_CLIENT_IDS.qa.web;
const BASE = { Issuer: ISSUER, ClientId: CLIENT, ENVIRONMENT: 'qa', Issuer__TESTBRAND: ISSUER, ClientId__TESTBRAND: CLIENT };

describe('the token must be of the request brand', () => {
	let remove = () => {};
	let realFetch: typeof fetch;
	let sign: (claims: object) => Promise<string>;
	let warns: unknown[];

	before(() => { remove = registerTestTenant(testTenant()); });
	after(() => remove());

	beforeEach(async () => {
		__resetClientForTests();
		warns = [];
		mock.method(logger, 'warn', (message: unknown, fields: unknown) => warns.push({ message, fields }));
		const { publicKey, privateKey } = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (claims) =>
			new SignJWT({ mode: 'access', type: 'user', properties: { id: 'usr_a', email: 'a@example.com' }, ...claims })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' })
				.setIssuer(ISSUER)
				.setAudience(CLIENT)
				.setSubject('user:abc')
				.setIssuedAt()
				.setExpirationTime('15m')
				.sign(privateKey);
		realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			if (url.pathname === '/.well-known/oauth-authorization-server') return Response.json({ issuer: url.origin, jwks_uri: `${url.origin}/.well-known/jwks.json` });
			if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
		mock.restoreAll();
	});

	const call = async (claims: object, tenant: string) => {
		const app = new Hono();
		app.use('/api/me', authMiddleware);
		app.get('/api/me', (c) => c.json({ userId: c.get('userId' as never) }));
		return (await app.request('/api/me', { headers: { Authorization: `Bearer ${await sign(claims)}` } }, tenantEnv(BASE, tenant))).status;
	};

	it("Al Ummah Now takes its own tokens and those from before brands, not another brand's", async () => {
		assert.equal(await call({}, 'default'), 200);
		assert.equal(await call({ tenant_id: 'default' }, 'default'), 200);
		assert.equal(await call({ tenant_id: 'testbrand' }, 'default'), 401);
		assert.equal(await call({ properties: { id: 'usr_a', tenantId: 'testbrand' } }, 'default'), 401);
	});

	it("another brand takes only its own tokens: not Al Ummah Now's, old or new", async () => {
		assert.equal(await call({ tenant_id: 'testbrand' }, 'testbrand'), 200);
		assert.equal(await call({}, 'testbrand'), 401);
		assert.equal(await call({ tenant_id: 'default' }, 'testbrand'), 401);
		assert.ok(warns.some((w) => (w as { message: string }).message === 'Access token belongs to another brand'));
	});

	it('a token naming two different brands belongs to neither', async () => {
		const both = { tenant_id: 'testbrand', properties: { id: 'usr_a', tenantId: 'default' } };
		assert.equal(await call(both, 'testbrand'), 401);
		assert.equal(await call(both, 'default'), 401);
	});
});
