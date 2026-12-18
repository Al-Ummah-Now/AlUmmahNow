/**
 * #437: the API rejects access tokens of revoked sign-ins (account deleted,
 * signed out of all devices, password reset, suspended) and reads the
 * revocation list cheaply (isolate cache + KV edge cache).
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { authMiddleware } from '../src/middleware/auth';
import { __resetClientForTests } from '../src/lib/openauth-client';
import {
	CACHE_MS,
	KV_CACHE_TTL_S,
	LEGACY_TOKEN_ISSUED_BEFORE_S,
	clearRevocationCache,
	decodeVerifiedClaims,
	isLegacyLongLivedToken,
	isRevoked,
	isTokenRevoked,
	clientIdOf,
} from '../src/lib/token-revocation';

const ISSUER = 'https://auth.test.example';
const nowS = () => Math.floor(Date.now() / 1000);

function fakeKv(entries: Record<string, unknown> = {}) {
	const reads: Array<{ key: string; cacheTtl?: number }> = [];
	return {
		reads,
		entries,
		kv: {
			async get(key: string, opts?: { type?: string; cacheTtl?: number }) {
				reads.push({ key, cacheTtl: opts?.cacheTtl });
				return entries[key] ?? null;
			},
		} as unknown as KVNamespace,
	};
}

describe('revocation rules', () => {
	beforeEach(() => clearRevocationCache());

	it('a sign-in before `before` is revoked, even when the token was refreshed after it', () => {
		const e = { v: 1, before: 1000 };
		assert.equal(isRevoked(null, { iat: 1 }), false);
		assert.equal(isRevoked(e, { authTime: 999, iat: 5000 }), true);
		assert.equal(isRevoked(e, { authTime: 1000, iat: 1000 }), false);
		assert.equal(isRevoked(e, { iat: 999 }), true);
		assert.equal(isRevoked(e, {}), true);
		assert.equal(isRevoked({ v: 1 }, { iat: 1 }), false);
	});

	it('reads KV at most once per user per isolate window, with the edge cache on', async () => {
		const { kv, reads } = fakeKv({ 'u:usr_a': { v: 1, before: 2000 } });
		const t = 1_000_000;
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', authTime: 1500 }, t), true);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', authTime: 2500 }, t + 1000), false);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_b', authTime: 1 }, t), false);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_b', authTime: 1 }, t + 5000), false);
		assert.deepEqual(reads, [
			{ key: 'u:usr_a', cacheTtl: KV_CACHE_TTL_S },
			{ key: 'u:usr_b', cacheTtl: KV_CACHE_TTL_S },
		]);
		// After the window the entry is read again (a revocation written meanwhile is seen)
		await isTokenRevoked(kv, { userId: 'usr_b', authTime: 1 }, t + CACHE_MS + 1);
		assert.equal(reads.length, 3);
	});

	it('fails open without a binding or when KV errors (tokens stay signature-checked and short-lived)', async () => {
		assert.equal(await isTokenRevoked(undefined, { userId: 'usr_a', iat: 1 }), false);
		const broken = { get: async () => { throw new Error('kv down'); } } as unknown as KVNamespace;
		assert.equal(await isTokenRevoked(broken, { userId: 'usr_a', iat: 1 }), false);
	});

	it('a legacy token lives longer than 15 minutes (+60 s slack) and was issued before the cutover (#663)', () => {
		const before = LEGACY_TOKEN_ISSUED_BEFORE_S - 3600;
		assert.equal(isLegacyLongLivedToken({ iat: before, exp: before + 30 * 86400 }), true);
		assert.equal(isLegacyLongLivedToken({ iat: before, exp: before + 961 }), true);
		assert.equal(isLegacyLongLivedToken({ iat: before, exp: before + 960 }), false, 'within the slack');
		assert.equal(isLegacyLongLivedToken({ iat: before, exp: before + 900 }), false);
		// A long-lived token after the cutover only comes from a local issuer without ACCESS_TOKEN_TTL
		assert.equal(isLegacyLongLivedToken({ iat: LEGACY_TOKEN_ISSUED_BEFORE_S, exp: LEGACY_TOKEN_ISSUED_BEFORE_S + 30 * 86400 }), false);
		assert.equal(isLegacyLongLivedToken({ exp: before + 30 * 86400 }), false);
		assert.equal(isLegacyLongLivedToken({}), false);
	});

	it('a signed-out device (s:<sid>) revokes only that sign-in (#442)', async () => {
		const { kv, reads } = fakeKv({ 's:sid_gone': { v: 1, before: 2000 } });
		const t = 2_000_000;
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', sid: 'sid_gone', authTime: 1500 }, t), true);
		// The same user's other device, and a later sign-in on that device, keep working
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', sid: 'sid_other', authTime: 1500 }, t), false);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', sid: 'sid_gone', authTime: 2500 }, t), false);
		// u: and s: are each read once per window
		assert.deepEqual(reads.map((r) => r.key).sort(), ['s:sid_gone', 's:sid_other', 'u:usr_a']);
		assert.ok(reads.every((r) => r.cacheTtl === KV_CACHE_TTL_S));
	});

	it('a disconnected app or agent (c:<user>:<client>) revokes only that user at that client (AUN-AGENTS)', async () => {
		const { kv } = fakeKv({ 'c:usr_a:https://agent.example/client.json': { v: 1, before: 2000 } });
		const t = 3_000_000;
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', clientId: 'https://agent.example/client.json', authTime: 1500 }, t), true);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', clientId: 'web-client', authTime: 1500 }, t), false);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_b', clientId: 'https://agent.example/client.json', authTime: 1500 }, t), false);
		assert.equal(await isTokenRevoked(kv, { userId: 'usr_a', clientId: 'https://agent.example/client.json', authTime: 2500 }, t), false);
	});

	it('decodes the client of a token: client_id, else act.client_id of an exchanged token', () => {
		const enc = (c: object) => `h.${Buffer.from(JSON.stringify(c)).toString('base64url')}.s`;
		assert.equal(decodeVerifiedClaims(enc({ iat: 1, client_id: 'app-1' })).clientId, 'app-1');
		assert.equal(decodeVerifiedClaims(enc({ iat: 1, act: { sub: 'https://mcp', client_id: 'app-2' } })).clientId, 'app-2');
		assert.equal(decodeVerifiedClaims(enc({ iat: 1 })).clientId, undefined);
		assert.deepEqual(clientIdOf({ client_id: 7 }), {});
	});

	it('decodes the sid of a verified token', () => {
		const payload = Buffer.from(JSON.stringify({ iat: 10, exp: 20, auth_time: 5, sid: 'sid_1' })).toString('base64url');
		assert.deepEqual(decodeVerifiedClaims(`h.${payload}.s`), { iat: 10, exp: 20, auth_time: 5, sid: 'sid_1' });
	});

	it('decodes the times of a verified token', () => {
		const payload = Buffer.from(JSON.stringify({ iat: 10, exp: 20, auth_time: 5 })).toString('base64url');
		assert.deepEqual(decodeVerifiedClaims(`h.${payload}.s`), { iat: 10, exp: 20, auth_time: 5 });
		assert.deepEqual(decodeVerifiedClaims('garbage'), {});
	});
});

describe('authMiddleware with the revocation list', () => {
	let realFetch: typeof fetch;
	let sign: (claims: Record<string, unknown>) => Promise<string>;

	beforeEach(async () => {
		__resetClientForTests();
		clearRevocationCache();
		const { publicKey, privateKey } = await generateKeyPair('ES256');
		const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
		sign = (claims) => {
			const jwt = new SignJWT({ mode: 'access', type: 'user', properties: { id: 'usr_a', email: 'a@example.com' }, ...claims })
				.setProtectedHeader({ alg: 'ES256', kid: 'k1' })
				.setIssuer(ISSUER)
				.setAudience('client-1')
				.setSubject('user:abc');
			// Explicit iat/exp in claims (legacy tokens) win over the 15-minute default
			if (claims.iat === undefined) jwt.setIssuedAt();
			if (claims.exp === undefined) jwt.setExpirationTime('15m');
			return jwt.sign(privateKey);
		};
		realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			if (url.pathname === '/.well-known/oauth-authorization-server') {
				return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/jwks.json` });
			}
			if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	const app = () => {
		const a = new Hono();
		a.use('/me', authMiddleware);
		a.get('/me', (c) => c.json({ userId: c.get('userId' as never), payload: (c.get('auth' as never) as any).payload }));
		return a;
	};
	const call = (token: string, env: Record<string, unknown>) =>
		app().request('/me', { headers: { Authorization: `Bearer ${token}` } }, { Issuer: ISSUER, ClientId: 'client-1', ENVIRONMENT: 'production', ...env });

	it('accepts a token with no revocation and reports its real iat/exp', async () => {
		const { kv } = fakeKv();
		const res = await call(await sign({ auth_time: nowS() - 60 }), { TOKEN_REVOCATIONS: kv });
		assert.equal(res.status, 200);
		const body = (await res.json()) as any;
		assert.equal(body.userId, 'usr_a');
		assert.ok(Math.abs(body.payload.exp - (nowS() + 900)) <= 2, 'the token exp, not a made-up hour');
		assert.ok(Math.abs(body.payload.iat - nowS()) <= 2);
	});

	it('rejects a token whose sign-in predates the revocation; a newer sign-in works', async () => {
		const { kv } = fakeKv({ 'u:usr_a': { v: 1, before: nowS() - 10 } });
		assert.equal((await call(await sign({ auth_time: nowS() - 3600 }), { TOKEN_REVOCATIONS: kv })).status, 401);
		clearRevocationCache();
		assert.equal((await call(await sign({ auth_time: nowS() - 5 }), { TOKEN_REVOCATIONS: kv })).status, 200);
	});

	it('rejects a legacy 30-day token with 401 so the client refreshes (#663)', async () => {
		const iat = LEGACY_TOKEN_ISSUED_BEFORE_S - 3600;
		const res = await call(await sign({ iat, exp: nowS() + 30 * 86400 }), {});
		assert.equal(res.status, 401);
		// A 15-minute token, and a long one from a local issuer after the cutover, still work
		assert.equal((await call(await sign({}), {})).status, 200);
		assert.equal((await call(await sign({ iat: LEGACY_TOKEN_ISSUED_BEFORE_S, exp: nowS() + 30 * 86400 }), {})).status, 200);
	});

	it('rejects a token of a signed-out device (s:<sid>); the user\'s other sign-ins work (#442)', async () => {
		const { kv } = fakeKv({ 's:sid_gone': { v: 1, before: nowS() - 10 } });
		assert.equal((await call(await sign({ sid: 'sid_gone', auth_time: nowS() - 3600 }), { TOKEN_REVOCATIONS: kv })).status, 401);
		assert.equal((await call(await sign({ sid: 'sid_other', auth_time: nowS() - 3600 }), { TOKEN_REVOCATIONS: kv })).status, 200);
	});

	it('rejects a token revoked by hash (t:<sha256>) when it carries no sid claim (#762)', async () => {
		const { tokenHashKey } = await import('../src/lib/token-revocation');
		const tok = await sign({ auth_time: nowS() - 60 });
		const { kv } = fakeKv({ [await tokenHashKey(tok)]: { v: 1, before: nowS() + 1 } });
		assert.equal((await call(tok, { TOKEN_REVOCATIONS: kv })).status, 401);
	});

	it('rejects a token of an app the user disconnected (c:<user>:<client_id>)', async () => {
		const { kv } = fakeKv({ 'c:usr_a:client-1': { v: 1, before: nowS() - 10 } });
		assert.equal((await call(await sign({ client_id: 'client-1', auth_time: nowS() - 3600 }), { TOKEN_REVOCATIONS: kv })).status, 401);
		clearRevocationCache();
		assert.equal((await call(await sign({ client_id: 'client-1', auth_time: nowS() - 5 }), { TOKEN_REVOCATIONS: kv })).status, 200);
	});

	it('without the binding nothing changes (rollout safety)', async () => {
		assert.equal((await call(await sign({ auth_time: nowS() - 3600 }), {})).status, 200);
	});
});
