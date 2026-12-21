/** Two brands on one admin API (wiki AUN-TENANTS): each brand's alert recipients are its own, in memory too. */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { registerTestTenant } from '@al-ummah/tenancy';
import { runWithTenant } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { alertRecipientsFor, clearAlertRecipientsCache } from '../src/lib/alert-recipients';

let remove = () => {};
before(() => { remove = registerTestTenant(testTenant()); });
after(() => remove());

const db = (errors: string[]) => ({
	prepare: () => ({ bind: () => ({ first: async () => ({ value: JSON.stringify({ errors, status: errors, contact: errors }), updated_by: 'usr_1', updated_at: '2026-12-20T00:00:00Z' }) }) }),
});

it('alert recipients read for one brand are not the other\'s', async () => {
	for (const id of ['default', 'testbrand']) runWithTenant(id, clearAlertRecipientsCache);
	const home = db(['ops@example.org']);
	const other = db(['team@example.net']);
	const read = (tenant: string, from: ReturnType<typeof db>) => runWithTenant(tenant, () => alertRecipientsFor(from as never, 'errors', 'hello@alummahnow.net'));
	assert.deepEqual(await read('default', home), ['ops@example.org']);
	assert.deepEqual(await read('testbrand', other), ['team@example.net']);
	assert.deepEqual(await read('default', other), ['ops@example.org'], 'the first brand\'s own memory');
});
