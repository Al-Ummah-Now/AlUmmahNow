/** Two brands on one realtime Worker (wiki AUN-TENANTS): sockets, channels and objects of one never reach the other. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { __setJwksForTests } from '../src/auth.ts';
import worker from '../src/index.ts';
import { WebSocketDurableObject } from '../src/websocket.ts';
import { makeSigner, WEB_CLIENT, type Signer } from './helpers.ts';
import { FakeNamespace, FakeSocket, installWorkerGlobals, restoreWorkerGlobals } from './fakes.ts';

const HOME = { host: 'realtime.alummahnow.net', issuer: 'https://auth.test.example' };
const OTHER = { host: 'realtime.testbrand.test', issuer: 'https://auth.testbrand.test' };
type Brand = typeof HOME;

let homeSigner: Signer;
let otherSigner: Signer;
let remove = () => {};
before(async () => {
	const tenant = testTenant();
	tenant.brand.domains.production.realtime = OTHER.host;
	remove = registerTestTenant(tenant);
	homeSigner = await makeSigner('home');
	otherSigner = await makeSigner('other');
	for (const id of ['default', 'testbrand']) runWithTenant(id, () => {
		__setJwksForTests(HOME.issuer, homeSigner.getKey);
		__setJwksForTests(OTHER.issuer, otherSigner.getKey);
	});
	installWorkerGlobals();
});
after(() => {
	restoreWorkerGlobals();
	remove();
});

function setup() {
	const ns = new FakeNamespace<any>((ctx, env) => {
		const name = [...ns.objects].find(([, e]) => e.ctx === ctx)?.[0] ?? '';
		// The runtime gives an object its own id, which carries the name it was made with
		Object.assign(ctx, { id: { name } });
		return new WebSocketDurableObject(ctx as any, env);
	});
	const env = {
		ENVIRONMENT: 'production', WEBSOCKET_DO: ns, SOCKET_SHARDS: 2, INTERNAL_API_KEY: 'k',
		Issuer: HOME.issuer, ALLOWED_CLIENT_IDS: WEB_CLIENT,
		Issuer__TESTBRAND: OTHER.issuer, ALLOWED_CLIENT_IDS__TESTBRAND: WEB_CLIENT,
	};
	ns.env = env;
	const fetch = (brand: Brand, path: string, init?: RequestInit) =>
		(worker.fetch as (r: Request, e: unknown, c: unknown) => Promise<Response>)(new Request(`https://${brand.host}${path}`, init), env, { waitUntil: () => undefined });
	const sockets = () => [...ns.objects].flatMap(([name, entry]) => entry.ctx.accepted.map(({ ws }) => ({ name, ws })));
	const connect = async (brand: Brand) => {
		const known = new Set(sockets().map((s) => s.ws));
		assert.equal((await fetch(brand, '/ws', { headers: { Upgrade: 'websocket' } })).status, 101);
		return sockets().find((s) => !known.has(s.ws))!;
	};
	// Auth names the brand in each token; one with none is Al Ummah Now's
	const signIn = async (socket: { name: string; ws: FakeSocket }, signer: Signer, issuer: string) => {
		const brand = issuer === OTHER.issuer ? { tenant_id: 'testbrand' } : {};
		const token = await signer.sign({ properties: { id: 'u1', email: 'u1@example.com' }, ...brand }, { issuer });
		await ns.call(socket.name, (o: any) => o.webSocketMessage(socket.ws, JSON.stringify({ type: 'authenticate', token })));
	};
	const notify = async (brand: Brand) => {
		const res = await fetch(brand, '/broadcast', {
			method: 'POST', headers: { 'X-API-Key': 'k', 'Content-Type': 'application/json' },
			body: JSON.stringify({ channel: 'user:u1', message: { type: 'notification', data: { from: brand.host } } }),
		});
		return (await res.json() as { delivered: number }).delivered;
	};
	return { ns, fetch, connect, signIn, notify };
}
const heard = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'notification').map((m) => (m.data as any).from);

test('a broadcast on one brand does not reach the same user ID on the other', async () => {
	const t = setup();
	const home = await t.connect(HOME);
	const other = await t.connect(OTHER);
	assert.notEqual(home.name, other.name);
	await t.signIn(home, homeSigner, HOME.issuer);
	await t.signIn(other, otherSigner, OTHER.issuer);

	assert.equal(await t.notify(HOME), 1);
	assert.deepEqual([heard(home.ws), heard(other.ws)], [[HOME.host], []]);
	assert.equal(await t.notify(OTHER), 1);
	assert.deepEqual([heard(home.ws), heard(other.ws)], [[HOME.host], [OTHER.host]]);
	for (const brand of [HOME, OTHER]) assert.equal((await (await t.fetch(brand, '/stats', { headers: { 'X-API-Key': 'k' } })).json() as any).connections, 1);
});

test('a sign-in of one brand does not open a session on the other', async () => {
	const t = setup();
	const other = await t.connect(OTHER);
	await t.signIn(other, homeSigner, HOME.issuer);
	assert.equal(await t.notify(OTHER), 0);
	assert.equal(await t.notify(HOME), 0);
	assert.deepEqual(heard(other.ws), []);
});
