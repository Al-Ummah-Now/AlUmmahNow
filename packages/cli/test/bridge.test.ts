import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Bridge, headerValue, type LocalToolSource } from '../src/mcp/bridge';
import { fakeIo, json } from './helpers';

const URL_MCP = 'https://mcp.qa.alummahnow.net/mcp';

function bridgeWith(route: (req: Request) => Response | Promise<Response>, sources: LocalToolSource[] = []) {
	const io = fakeIo({ fetch: route });
	const bridge = new Bridge(io, { url: URL_MCP, token: async () => 'tok', lang: 'en', client: 'aun-cli/test', sources });
	return { io, bridge };
}

describe('aun mcp bridge', () => {
	it('sends the 2026-07-28 headers that must match the body', async () => {
		const seen: Request[] = [];
		const { io, bridge } = bridgeWith(async (req) => {
			seen.push(req);
			const body = (await req.json()) as { id: number };
			return json({ jsonrpc: '2.0', id: body.id, result: { content: [], resultType: 'complete' } });
		});
		await bridge.handle(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'aun_whoami', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
			}),
		);
		const h = seen[0]!.headers;
		assert.equal(h.get('Authorization'), 'Bearer tok');
		assert.equal(h.get('Mcp-Method'), 'tools/call');
		assert.equal(h.get('Mcp-Name'), 'aun_whoami');
		assert.equal(h.get('MCP-Protocol-Version'), '2026-07-28');
		assert.deepEqual(JSON.parse(io.stdout[0]!), { jsonrpc: '2.0', id: 1, result: { content: [], resultType: 'complete' } });
		assert.ok(!io.stdout.join('').includes('tok'), 'the token never reaches stdout');
	});

	it('2025-11-25: keeps the negotiated version and the session id', async () => {
		const seen: Request[] = [];
		const { bridge } = bridgeWith(async (req) => {
			seen.push(req);
			const body = (await req.json()) as { id?: number; method: string };
			if (body.method === 'initialize') return json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25' } }, 200, { 'Mcp-Session-Id': 'sess-1' });
			if (body.id === undefined) return new Response(null, { status: 202 });
			return json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
		});
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }));
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
		assert.equal(seen[0]!.headers.get('MCP-Protocol-Version'), null);
		assert.equal(seen[2]!.headers.get('MCP-Protocol-Version'), '2025-11-25');
		assert.equal(seen[2]!.headers.get('Mcp-Session-Id'), 'sess-1');
	});

	it('local sources add their tools, answer their calls and hide what they replace', async () => {
		const studio: LocalToolSource = {
			name: 'studio',
			tools: async () => [{ name: 'studio_publish' }],
			call: async (name) => ({ content: [{ type: 'text', text: `local ${name}` }] }),
			replaces: (remote) => remote === 'aun_publish_or_schedule',
		};
		let remoteCalls = 0;
		const { io, bridge } = bridgeWith(async (req) => {
			remoteCalls++;
			const body = (await req.json()) as { id: number };
			return json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'aun_whoami' }, { name: 'aun_publish_or_schedule' }] } });
		}, [studio]);
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
		assert.deepEqual(
			JSON.parse(io.stdout[0]!).result.tools.map((t: { name: string }) => t.name),
			['studio_publish', 'aun_whoami'],
		);
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'studio_publish', arguments: {} } }));
		assert.equal(JSON.parse(io.stdout[1]!).result.content[0].text, 'local studio_publish');
		assert.equal(remoteCalls, 1, 'the local call never went to the connector');
	});

	it('an unreachable local source adds nothing and hides nothing', async () => {
		const away: LocalToolSource = { name: 'studio', tools: async () => null, call: async () => ({}), replaces: () => true };
		const { io, bridge } = bridgeWith(async (req) => json({ jsonrpc: '2.0', id: ((await req.json()) as { id: number }).id, result: { tools: [{ name: 'aun_whoami' }] } }), [away]);
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
		assert.deepEqual(JSON.parse(io.stdout[0]!).result.tools, [{ name: 'aun_whoami' }]);
	});

	it('a refused token and bad input become JSON-RPC errors', async () => {
		const { io, bridge } = bridgeWith(async () => new Response(null, { status: 401 }));
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }));
		await bridge.handle('not json');
		assert.equal(JSON.parse(io.stdout[0]!).error.code, -32001);
		assert.equal(JSON.parse(io.stdout[1]!).error.code, -32700);
	});

	it('reads answers sent as server-sent events', async () => {
		const { io, bridge } = bridgeWith(
			async () => new Response('event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{}}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
		);
		await bridge.handle(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
		assert.deepEqual(JSON.parse(io.stdout[0]!), { jsonrpc: '2.0', id: 3, result: {} });
	});

	it('non-ASCII tool names go base64 in Mcp-Name', () => {
		assert.equal(headerValue('aun_whoami'), 'aun_whoami');
		assert.equal(headerValue('أداة'), `=?base64?${Buffer.from('أداة').toString('base64')}?=`);
	});
});
