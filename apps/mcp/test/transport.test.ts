import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { route } from '../src/index';
import { fakeBackends, legacyRequest, makeEnv, modernRequest, ONE_CHANNEL, RESOURCE, resetAll, token } from './helpers';

beforeEach(resetAll);

describe('discovery and challenges (RFC 9728, RFC 6750)', () => {
	test('PRM at the resource path and the root: every resource scope, never offline_access', async () => {
		const env = makeEnv();
		for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
			const res = await route(new Request(`https://mcp.qa.alummahnow.net${path}`), env);
			assert.equal(res.status, 200);
			const doc = (await res.json()) as Record<string, any>;
			assert.equal(doc.resource, RESOURCE);
			assert.deepEqual(doc.authorization_servers, ['https://auth.qa.alummahnow.net']);
			assert.deepEqual(doc.bearer_methods_supported, ['header']);
			assert.ok(doc.scopes_supported.includes('videos:write') && doc.scopes_supported.includes('import:write'));
			assert.ok(!doc.scopes_supported.includes('offline_access'));
		}
	});

	test('no token: 401 with resource_metadata and the read scopes', async () => {
		const res = await route(modernRequest('tools/list', {}, { token: '' }), makeEnv());
		assert.equal(res.status, 401);
		assert.equal(
			res.headers.get('WWW-Authenticate'),
			'Bearer resource_metadata="https://mcp.qa.alummahnow.net/.well-known/oauth-protected-resource/mcp", scope="videos:read channels:read"',
		);
	});

	test('a bad signature, another audience, an expired token, no client_id or a revoked app: 401 invalid_token', async () => {
		const env = makeEnv();
		const cases = [
			'bad',
			token({ aud: 'https://videos.api.qa.alummahnow.net' }),
			token({ aud: [RESOURCE, 'other'] }),
			token({ exp: Math.floor(Date.now() / 1000) - 5 }),
			token({ client_id: undefined }),
		];
		for (const t of cases) {
			const res = await route(modernRequest('tools/list', {}, { token: t }), env);
			assert.equal(res.status, 401, t.slice(0, 30));
			assert.match(res.headers.get('WWW-Authenticate') ?? '', /^Bearer error="invalid_token", resource_metadata=/);
		}
		await env.kv.revocations.put('c:usr_1:https://claude.ai/oauth/claude-code-client-metadata', JSON.stringify({ v: 1, before: Math.floor(Date.now() / 1000) + 10 }));
		const revoked = await route(modernRequest('tools/list'), env);
		assert.equal(revoked.status, 401);
	});

	test('GET is 405, unknown browser origins are 403, allowed ones get CORS', async () => {
		const env = makeEnv();
		assert.equal((await route(new Request(RESOURCE, { headers: { Authorization: `Bearer ${token()}` } }), env)).status, 405);
		const evil = modernRequest('tools/list', {}, { headers: { Origin: 'https://evil.example' } });
		assert.equal((await route(evil, env)).status, 403);
		const ok = await route(modernRequest('tools/list', {}, { headers: { Origin: 'https://claude.ai' } }), env);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers.get('Access-Control-Allow-Origin'), 'https://claude.ai');
	});
});

describe('2026-07-28', () => {
	test('server/discover: both versions, serverInfo in _meta, resultType, private and uncached', async () => {
		const res = await route(modernRequest('server/discover'), makeEnv());
		assert.equal(res.status, 200);
		const body = (await res.json()) as any;
		assert.deepEqual(body.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
		assert.equal(body.result.resultType, 'complete');
		assert.equal(body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'al-ummah-now');
		assert.equal(body.result.cacheScope, 'private');
		assert.equal(body.result.ttlMs, 0);
	});

	test('headers that disagree with the body: 400 -32020', async () => {
		const env = makeEnv();
		const wrongMethod = modernRequest('tools/list', {}, { headers: { 'Mcp-Method': 'tools/call' } });
		const res = await route(wrongMethod, env);
		assert.equal(res.status, 400);
		assert.equal(((await res.json()) as any).error.code, -32020);
		const wrongName = modernRequest('tools/call', { name: 'aun_whoami', arguments: {} }, { headers: { 'Mcp-Name': 'aun_list_channels' } });
		assert.equal(((await (await route(wrongName, env)).json()) as any).error.code, -32020);
		const versionSkew = modernRequest('tools/list', {}, { headers: { 'MCP-Protocol-Version': '2025-11-25' } });
		assert.equal(((await (await route(versionSkew, env)).json()) as any).error.code, -32020);
	});

	test('a version this server does not speak: 400 -32022 with the supported list', async () => {
		const meta = { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientCapabilities': {} };
		const res = await route(modernRequest('tools/list', {}, { meta, headers: { 'MCP-Protocol-Version': '1900-01-01' } }), makeEnv());
		assert.equal(res.status, 400);
		const body = (await res.json()) as any;
		assert.equal(body.error.code, -32022);
		assert.equal(body.error.data.requested, '1900-01-01');
		assert.ok(body.error.data.supported.includes('2026-07-28'));
	});

	test('unknown methods are 404 -32601; ping is not a modern method (initialize is always the 2025 handshake)', async () => {
		for (const method of ['resources/list', 'ping']) {
			const res = await route(modernRequest(method), makeEnv());
			assert.equal(res.status, 404, method);
			assert.equal(((await res.json()) as any).error.code, -32601);
		}
	});

	test('tools/list: only tools the scopes allow (whoami always), localized, private and uncached', async () => {
		const env = makeEnv();
		const readOnly = token({ scope: 'channels:read' });
		const res = await route(modernRequest('tools/list', {}, { token: readOnly, headers: { 'X-App-Locale': 'ar' } }), env);
		const body = (await res.json()) as any;
		const names = body.result.tools.map((t: any) => t.name);
		assert.ok(names.includes('aun_whoami') && names.includes('aun_list_channels'));
		assert.ok(!names.includes('aun_pull_video_from_url') && !names.includes('aun_get_upload_status'));
		assert.equal(body.result.tools.find((t: any) => t.name === 'aun_list_channels').title, 'قنواتي');
		assert.equal(body.result.cacheScope, 'private');
		assert.equal(body.result.ttlMs, 0);

		const none = await route(modernRequest('tools/list', {}, { token: token({ scope: 'openid' }) }), env);
		assert.deepEqual(((await none.json()) as any).result.tools.map((t: any) => t.name), ['aun_whoami']);
	});

	test('every listed tool has annotations, securitySchemes and an object input schema', async () => {
		const all = token({ scope: 'videos:read videos:write channels:read channels:write' });
		const body = (await (await route(modernRequest('tools/list', {}, { token: all }), makeEnv())).json()) as any;
		for (const t of body.result.tools) {
			assert.ok(t.name.length <= 64, t.name);
			assert.equal(t.inputSchema.type, 'object', t.name);
			assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name);
			assert.ok(Array.isArray(t.securitySchemes) && t.securitySchemes[0].type === 'oauth2', t.name);
			assert.deepEqual(t._meta.securitySchemes, t.securitySchemes, t.name);
		}
		assert.equal(body.result.tools.find((t: any) => t.name === 'aun_whoami')._meta['openai/profile'], true);
	});
});

describe('2025-11-25 compatibility', () => {
	test('initialize opens a KV session bound to the person and app; DELETE ends it', async () => {
		const env = makeEnv();
		const init = await route(legacyRequest('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } }), env);
		assert.equal(init.status, 200);
		const body = (await init.json()) as any;
		assert.equal(body.result.protocolVersion, '2025-11-25');
		assert.equal(body.result.serverInfo.name, 'al-ummah-now');
		const sid = init.headers.get('Mcp-Session-Id');
		assert.ok(sid && sid.length >= 32);

		const list = await route(legacyRequest('tools/list', {}, { headers: { 'Mcp-Session-Id': sid } }), env);
		assert.equal(list.status, 200);
		assert.equal(((await list.json()) as any).result.resultType, undefined);

		const other = token({ properties: { id: 'usr_2', email: 'other@example.com' } });
		assert.equal((await route(legacyRequest('tools/list', {}, { token: other, headers: { 'Mcp-Session-Id': sid } }), env)).status, 403);

		const notification = await route(legacyRequest('notifications/initialized', {}, { notification: true, headers: { 'Mcp-Session-Id': sid } }), env);
		assert.equal(notification.status, 202);

		const del = await route(new Request(RESOURCE, { method: 'DELETE', headers: { Authorization: `Bearer ${token()}`, 'Mcp-Session-Id': sid } }), env);
		assert.equal(del.status, 204);
		assert.equal((await route(legacyRequest('tools/list', {}, { headers: { 'Mcp-Session-Id': sid } }), env)).status, 404);
	});

	test('an unknown older version gets the newest 2025 version; stateless calls need no session', async () => {
		const env = makeEnv();
		const init = await route(legacyRequest('initialize', { protocolVersion: '2024-11-05', capabilities: {} }), env);
		assert.equal(((await init.json()) as any).result.protocolVersion, '2025-11-25');
		const ping = await route(legacyRequest('ping'), env);
		assert.deepEqual(((await ping.json()) as any).result, {});
	});

	test('tools/call works without a session (ChatGPT stateless)', async () => {
		const env = makeEnv();
		const backends = fakeBackends(() => Response.json(ONE_CHANNEL));
		const res = await route(legacyRequest('tools/call', { name: 'aun_list_channels', arguments: {} }), env, backends);
		const body = (await res.json()) as any;
		assert.equal(body.result.isError, false);
		assert.equal(body.result.structuredContent.channels[0].id, 'ch_a');
	});
});
