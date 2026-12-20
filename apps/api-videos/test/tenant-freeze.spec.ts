/** A write freeze is one for all tenants (wiki AUN-TENANTS): it is set once and stops every brand's API. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { registerTestTenant } from '@al-ummah/tenancy';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import worker from '../src/index';

const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as never;

describe('write freeze', () => {
	let remove = () => {};
	before(() => { remove = registerTestTenant(testTenant()); });
	after(() => remove());

	it('stops writes on every tenant\'s API', async () => {
		const stored = new Map<string, string>();
		const env = { APP_CONFIG: { get: async (key: string) => stored.get(key) ?? null } } as never;
		const write = async (host: string) => (await worker.fetch(new Request(`https://${host}/api/v1/no-such-write`, { method: 'POST' }), env, ctx)).status;
		const hosts = ['videos.api.alummahnow.net', 'api.testbrand.test'];
		for (const host of hosts) assert.notEqual(await write(host), 503, `${host} before`);
		stored.set('maintenance:write-freeze', 'on');
		for (const host of hosts) assert.equal(await write(host), 503, `${host} frozen`);
	});
});
