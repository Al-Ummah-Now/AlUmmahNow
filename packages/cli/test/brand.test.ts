/** Two brands on one computer (wiki AUN-TENANTS): saved sign-ins, servers and prompts are kept apart. */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { registerTestTenant, type Tenant } from '@al-ummah/tenancy';
import { profileKey, readConfig } from '../src/config';
import { main } from '../src/main';
import { accountFor, openStore } from '../src/store/index';
import { fakeIo, json, jwt, type FakeIo } from './helpers';

let remove = () => {};
// By address: the type check covers this package's own files only
const addBrand = async () => {
	const { testTenant } = (await import(new URL('../../tenancy/test/fixture.ts', import.meta.url).href)) as { testTenant(): Tenant };
	remove = registerTestTenant(testTenant());
};
afterEach(() => { remove(); remove = () => {}; });

const run = (io: FakeIo, ...argv: string[]) => main(argv, () => io);

/** Auth and the videos API of both brands: each signs in its own person. */
function bothBrands(env: Record<string, string> = {}) {
	const called: string[] = [];
	let now = Date.now();
	const io = fakeIo({
		env,
		now: () => now,
		sleep: async (ms) => { now += ms; },
		fetch: (req) => {
			const { host, origin, pathname } = new URL(req.url);
			called.push(`${host}${pathname}`);
			if (pathname === '/.well-known/oauth-authorization-server') return json({ device_authorization_endpoint: `${origin}/device_authorization`, token_endpoint: `${origin}/token` });
			if (pathname === '/device_authorization') return json({ device_code: 'dc', user_code: 'BCDF-GHJK', verification_uri: `${origin}/activate`, expires_in: 600, interval: 5 });
			if (pathname === '/token') return json({ access_token: jwt({ properties: { id: 'u1', email: `me@${host}` }, scope: 'videos:read channels:read' }), refresh_token: `refresh-${host}`, expires_in: 3600 });
			if (pathname === '/token/revoke') return json({});
			return json({ code: 'not_found', message: 'none', lang: 'en' }, 404);
		},
	});
	return { io, called };
}
const saved = async (io: FakeIo, key: string) => {
	const raw = await (await openStore(io)).get(accountFor(key, 'api'));
	return raw ? (JSON.parse(raw) as { refresh_token: string }).refresh_token : null;
};

describe('--brand', () => {
	it('keeps each brand\'s sign-in under its own name and talks to its own servers', async () => {
		await addBrand();
		const { io, called } = bothBrands();
		assert.equal(await run(io, 'auth', 'login', '--device'), 0);
		assert.equal(await run(io, 'auth', 'login', '--device', '--brand', 'testbrand'), 0, io.stderr.join('\n'));
		assert.equal(await saved(io, 'default'), 'refresh-auth.alummahnow.net');
		assert.equal(await saved(io, profileKey('default', 'testbrand')), 'refresh-auth.testbrand.test');
		assert.ok(called.includes('auth.testbrand.test/token'));

		// The sign-in chose the brand for the next commands; AUN_BRAND and --brand still win
		assert.equal((await readConfig(io)).brand, 'testbrand');
		const whoami = async (...flags: string[]) => {
			io.stdout.length = 0;
			await run(io, 'auth', 'whoami', '--json', ...flags);
			return io.stdout.join('\n');
		};
		assert.match(await whoami(), /me@auth\.testbrand\.test/);
		assert.match(await whoami('--brand', 'default'), /me@auth\.alummahnow\.net/);
		(io.env as Record<string, string>).AUN_BRAND = 'default';
		assert.match(await whoami(), /me@auth\.alummahnow\.net/);

		// Signing out of one leaves the other
		assert.equal(await run(io, 'auth', 'logout', '--brand', 'testbrand'), 0);
		assert.equal(await saved(io, profileKey('default', 'testbrand')), null);
		assert.equal(await saved(io, 'default'), 'refresh-auth.alummahnow.net');
		assert.ok(called.includes('auth.testbrand.test/token/revoke'));
	});

	it('a command on a brand without a sign-in does not use another brand\'s', async () => {
		await addBrand();
		const { io, called } = bothBrands();
		await run(io, 'auth', 'login', '--device');
		called.length = 0;
		io.stderr.length = 0;
		assert.notEqual(await run(io, 'channels', 'list', '--brand', 'testbrand'), 0);
		assert.deepEqual(called, []);
		assert.match(io.stderr.join('\n'), /--brand testbrand/);
	});

	it('an unknown brand is refused, and one brand alone is never named', async () => {
		const { io } = bothBrands();
		assert.equal(await run(io, 'auth', 'whoami', '--brand', 'nobrand'), 2);
		assert.match(io.stderr.join('\n'), /nobrand/);
		await run(io, 'auth', 'login', '--device');
		io.stdout.length = 0;
		await run(io, 'auth', 'whoami');
		assert.doesNotMatch(io.stdout.join('\n'), /Brand/);
	});
});
