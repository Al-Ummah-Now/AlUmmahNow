/** Two brands on one connector (wiki AUN-TENANTS): a session, a saved result or a token of one is nothing to the other. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant, withTenancy } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { __setVerifierForTests } from '../src/auth/token';
import { readSecret } from '../src/env';
import { route } from '../src/index';
import { fakeBackends, legacyRequest, makeEnv, modernRequest, ONE_CHANNEL, resetAll, RESOURCE, token } from './helpers';

const OTHER = 'https://mcp.testbrand.test/mcp';
const OTHER_ISSUER = 'https://auth.testbrand.test';
const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };

let remove = () => {};
before(() => { remove = registerTestTenant(testTenant()); });
after(() => remove());
beforeEach(() => {
	resetAll();
	runWithTenant('testbrand', () => __setVerifierForTests(OTHER_ISSUER, async () => ({ ok: true, userId: 'usr_1', email: 'person@example.com' })));
});

function setup() {
	const secret = (value: string) => ({ get: async () => value });
	const env = {
		...makeEnv(),
		AGENT_MCP_CLIENT_SECRET: secret('home-secret'),
		MCP_RESOURCE__TESTBRAND: OTHER,
		OPENAUTH_ISSUER__TESTBRAND: OTHER_ISSUER,
		VIDEOS_API_RESOURCE__TESTBRAND: 'https://api.testbrand.test',
		AGENT_MCP_CLIENT_ID__TESTBRAND: 'mcp-gateway-testbrand',
		AGENT_MCP_CLIENT_SECRET__TESTBRAND: secret('other-secret'),
		MCP_STATE_KEY__TESTBRAND: 'other-state-key',
	};
	let pulls = 0;
	const backends = fakeBackends((_req, url) => {
		if (url.pathname === '/api/v1/channels/access') return Response.json(ONE_CHANNEL);
		if (url.pathname === '/api/v1/videos/upload/pull') return Response.json({ success: true, result: { videoId: `vid_${++pulls}`, status: 'pulling', bytes: 1 } }, { status: 202 });
		return Response.json({ success: true, data: {} });
	});
	const worker = withTenancy({ fetch: (request: Request, view: never) => route(request, view, backends) });
	const send = (request: Request, at: string = RESOURCE) =>
		(worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(at === RESOURCE ? request : new Request(at, request), env, ctx);
	return { env, backends, send };
}
const WRITE = { scope: 'channels:read channels:write videos:read videos:write' };
const otherToken = (claims = {}) => token({ iss: OTHER_ISSUER, aud: OTHER, tenant_id: 'testbrand', ...claims });

test('a token for one brand is refused by the other', async () => {
	const t = setup();
	const list = (bearer: string, at?: string) => t.send(modernRequest('tools/list', {}, { token: bearer }), at);
	assert.equal((await list(token())).status, 200);
	assert.equal((await list(otherToken(), OTHER)).status, 200);
	assert.equal((await list(token(), OTHER)).status, 401);
	assert.equal((await list(otherToken())).status, 401);
});

test('a session opened on one brand does not exist on the other', async () => {
	const t = setup();
	const init = await t.send(legacyRequest('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }));
	const sid = init.headers.get('Mcp-Session-Id')!;
	const list = (bearer: string, at?: string) => t.send(legacyRequest('tools/list', {}, { token: bearer, headers: { 'Mcp-Session-Id': sid } }), at);
	assert.equal((await list(token())).status, 200);
	assert.equal((await list(otherToken(), OTHER)).status, 404);
	assert.equal((await list(token())).status, 200);
});

test('the same idempotency key on both brands is two actions', async () => {
	const t = setup();
	const pull = async (bearer: string, at?: string) => {
		const args = { url: 'https://cdn.example.com/a.mp4', title: 'A', idempotency_key: 'pull-1' };
		const body = (await (await t.send(modernRequest('tools/call', { name: 'aun_pull_video_from_url', arguments: args }, { token: bearer }), at)).json()) as any;
		return JSON.stringify(body.result.structuredContent);
	};
	const home = await pull(token(WRITE));
	const other = await pull(otherToken(WRITE), OTHER);
	assert.match(home, /vid_1/);
	assert.match(other, /vid_2/);
	assert.equal(await pull(token(WRITE)), home);
	const hosts = t.backends.apiCalls.filter((c) => c.url.endsWith('/pull')).map((c) => new URL(c.url).host);
	assert.deepEqual(hosts, ['videos.api.qa.alummahnow.net', 'api.testbrand.test']);
});

test('a secret read for one brand is not kept for the other', async () => {
	const t = setup();
	const worker = withTenancy({ fetch: async (_r: Request, view: any) => new Response(await readSecret('AGENT_MCP_CLIENT_SECRET', view.AGENT_MCP_CLIENT_SECRET)) });
	const read = async (at: string) => (await (worker.fetch as any)(new Request(at), t.env, ctx)).text();
	assert.deepEqual([await read(RESOURCE), await read(OTHER), await read(RESOURCE)], ['home-secret', 'other-secret', 'home-secret']);
});
