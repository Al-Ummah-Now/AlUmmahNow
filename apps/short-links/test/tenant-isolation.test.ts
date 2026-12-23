/** Two brands on one short-links Worker (wiki AUN-TENANTS): a link looked up for one is never the other's answer. */
import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerTestTenant, type Tenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { handle, type Env } from '../src/index';
import { resetShortLinksWellKnownCache } from '../src/well-known';

const VID = '3f1c2b9e-1a2b-4c3d-8e9f-0123456789ab';
const ENV: Env = { SITE_ORIGIN: 'https://videos.alummahnow.net', WWW_ORIGIN: 'https://www.alummahnow.net', API_ORIGIN: 'https://videos.api.alummahnow.net', SHORTS_PATH: 'video', ENVIRONMENT: 'production' };

let remove = () => {};
before(async () => {
	// By address: the type check covers this app's own files only
	const { testTenant } = (await import(new URL('../../../packages/tenancy/test/fixture.ts', import.meta.url).href)) as { testTenant(): Tenant };
	remove = registerTestTenant(testTenant());
});
after(() => remove());

it('the lookup kept at the edge for one brand is not the other\'s', async () => {
	const stored = new Map<string, Response>();
	const cache = {
		match: async (key: RequestInfo | URL) => stored.get(String(key))?.clone(),
		put: async (key: RequestInfo | URL, res: Response) => void stored.set(String(key), res.clone()),
	};
	/** Only the first brand has the video */
	const api = (has: boolean) => async (input: string) => {
		const path = new URL(input).pathname;
		if (path === '/api/analytics/events') return new Response('{}', { status: 202 });
		return path === `/api/videos/${VID}` && has ? Response.json({ id: VID, title: 'A video', isShort: false }) : Response.json({ error: 'not found' }, { status: 404 });
	};
	const open = (tenant: string, has: boolean) => runWithTenant(tenant, async () => {
		const pending: Promise<unknown>[] = [];
		const res = await handle(new Request(`https://short.example/v/${VID}`, { headers: { 'user-agent': 'Mozilla/5.0 Safari/605' } }), ENV, { waitUntil: (p) => void pending.push(p) }, { fetch: api(has), cache });
		await Promise.all(pending);
		return res.status;
	});
	assert.equal(await open('default', true), 301);
	assert.equal(await open('testbrand', false), 404);
	assert.equal(await open('default', false), 301, 'the first brand\'s own kept answer');
	assert.equal(stored.size, 2);
});

it('the association files kept at the edge for one brand are never the other\'s', async () => {
	const stored = new Map<string, Response>();
	const cache = {
		match: async (key: RequestInfo | URL) => stored.get(String(key))?.clone(),
		put: async (key: RequestInfo | URL, res: Response) => void stored.set(String(key), res.clone()),
	};
	const env: Env = { ...ENV, ADMIN_API_ORIGIN: 'https://admin.api.alummahnow.net' };
	const bodies: Record<string, string> = { default: '[{"app":"first"}]', testbrand: '[{"app":"second"}]' };
	const open = (tenant: string, body: string | null) => runWithTenant(tenant, async () => {
		resetShortLinksWellKnownCache();
		const pending: Promise<unknown>[] = [];
		const res = await handle(new Request('https://short.example/.well-known/assetlinks.json'), env, { waitUntil: (p) => void pending.push(p) }, { fetch: async () => (body ? new Response(body) : new Response('', { status: 503 })), cache });
		await Promise.all(pending);
		return { status: res.status, body: await res.text() };
	});
	await open('default', bodies.default!);
	assert.equal((await open('testbrand', null)).status, 503, 'the first brand\'s file is not served');
	await open('testbrand', bodies.testbrand!);
	for (const tenant of ['default', 'testbrand']) assert.deepEqual(await open(tenant, null), { status: 200, body: bodies[tenant] });
	assert.equal(stored.size, 2);
});
