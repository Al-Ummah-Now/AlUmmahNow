import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mcpReport, mcpSmoke } from '../mcp-smoke.ts';

const PRM = 'https://mcp.stage.alummahnow.net/.well-known/oauth-protected-resource/mcp';

/** The stage MCP Worker as it answers without a token (apps/mcp src/index.ts, protocol/handler.ts). */
function fakeFetch(opts: { broken?: boolean; wrongIssuer?: boolean; noOriginCheck?: boolean } = {}) {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		if (opts.broken) return new Response('origin down', { status: 522 });
		if (url.pathname === '/health') return Response.json({ ok: true, version: '0.1.0' });
		if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
			return Response.json({ resource: 'https://mcp.stage.alummahnow.net/mcp', authorization_servers: [opts.wrongIssuer ? 'https://auth.qa.alummahnow.net' : 'https://auth.stage.alummahnow.net'] });
		}
		if (url.pathname === '/mcp' && init?.method === 'POST') {
			const origin = new Headers(init.headers).get('origin');
			if (origin && !opts.noOriginCheck) return new Response('Forbidden', { status: 403 });
			return new Response(null, { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${PRM}", scope="videos:read channels:read"` } });
		}
		return new Response('Not found', { status: 404 });
	}) as typeof fetch;
}

describe('MCP smoke', () => {
	it('passes when the Worker serves health, its metadata, the 401 challenge and the origin check', async () => {
		const r = await mcpSmoke('stage', { fetch: fakeFetch() });
		assert.equal(r.length, 4);
		assert.ok(r.every((x) => x.ok), JSON.stringify(r));
	});
	it('fails when the metadata points at another env’s Auth server', async () => {
		const r = await mcpSmoke('stage', { fetch: fakeFetch({ wrongIssuer: true }) });
		assert.deepEqual(r.map((x) => x.ok), [true, false, true, true]);
	});
	it('fails when any browser origin is let in', async () => {
		const r = await mcpSmoke('stage', { fetch: fakeFetch({ noOriginCheck: true }) });
		assert.deepEqual(r.map((x) => x.ok), [true, true, true, false]);
	});
	it('fails every check when the host is down', async () => {
		const r = await mcpSmoke('stage', { fetch: fakeFetch({ broken: true }) });
		assert.deepEqual(r.map((x) => x.ok), [false, false, false, false]);
	});
});

describe('MCP smoke on a new custom domain', () => {
	it('waits for DNS/TLS, then checks', async () => {
		let calls = 0;
		const ok = fakeFetch();
		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			if (++calls <= 3) throw new TypeError('fetch failed');
			return ok(input, init);
		}) as typeof fetch;
		const report = await mcpReport('stage', { fetch: fetchImpl, sleep: async () => {} });
		assert.equal(report.unreachable, false);
		assert.ok(report.results.every((x) => x.ok), JSON.stringify(report.results));
	});
	it('a host that never answers is reported unreachable, nothing checked', async () => {
		const report = await mcpReport('production', { fetch: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch, sleep: async () => {}, reachAttempts: 4 });
		assert.equal(report.unreachable, true);
		assert.equal(report.results.length, 1);
	});
});
