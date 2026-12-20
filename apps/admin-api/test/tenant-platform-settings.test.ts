/** Platform-wide settings from a brand's side (wiki AUN-TENANTS 3.6): read from the one copy, never changed by a brand. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { clearRetentionCache } from '@al-ummah/shared-types';
import { registerTestTenant } from '@al-ummah/tenancy';
import { tenantEnv } from '@al-ummah/tenancy/worker';
import { testTenant } from '../../../packages/tenancy/test/fixture.ts';
import { app } from '../src/index';
import { writeAlertRecipients } from '../src/lib/alert-recipients';
import { retentionDays, setRetentionDays } from '../src/lib/csam';
import { sourceDb } from '../src/lib/jobs-dashboard/project';
import { loadTenantRetention } from '../src/lib/tenant-retention';
import { platformStore } from '@al-ummah/tenancy/worker';

const bucket = (doc: unknown) => ({ get: async () => (doc ? { json: async () => doc } : null) });
const csamDb = (days: string) => ({ prepare: () => ({ bind: () => ({ first: async () => ({ value: days }), run: async () => ({}) }) }) });

describe('platform-wide settings', () => {
  let remove = () => {};
  before(() => { remove = registerTestTenant(testTenant()); });
  after(() => { remove(); clearRetentionCache(); });

  it('a write freeze stops every brand\'s admin API', async () => {
    const { default: worker } = await import('../src/index');
    const env = { APP_CONFIG: { get: async (key: string) => (key === 'maintenance:write-freeze' ? 'on' : null) } };
    for (const host of ['admin.api.alummahnow.net', 'testbrand.test']) {
      const res = await worker.fetch(new Request(`https://${host}/api/nothing`, { method: 'POST' }), env as never, { waitUntil: () => undefined } as never);
      assert.equal(res.status, 503, host);
    }
    assert.ok(app);
  });

  it('the errors window is the platform\'s, the restore window the brand\'s', async () => {
    const raw = {
      global_settings: bucket({ softDelete: { days: 30, promises: [] }, errors: { days: 60, promises: [] } }),
      global_settings__TESTBRAND: bucket({ softDelete: { days: 14, promises: [] }, errors: { days: 7, promises: [] } }),
    };
    const read = async (tenant: string) => {
      const { softDeleteDays, errorDays } = await loadTenantRetention(tenantEnv(raw, tenant), Date.now(), true);
      return [softDeleteDays, errorDays];
    };
    assert.deepEqual(await read('testbrand'), [14, 60]);
    assert.deepEqual(await read('default'), [30, 60]);
    assert.deepEqual(await loadTenantRetention(tenantEnv({ ...raw, global_settings__TESTBRAND: bucket(null) }, 'testbrand'), Date.now(), true).then((v) => [v.softDeleteDays, v.errorDays]), [30, 60]);
  });

  it('child-safety retention is read from the platform, and a brand can\'t change it', async () => {
    const env = tenantEnv({ REPORTS_DB: csamDb('900'), REPORTS_DB__TESTBRAND: csamDb('400') }, 'testbrand');
    assert.equal(await retentionDays(platformStore(env, 'REPORTS_DB') as never), 900);
    await assert.rejects(setRetentionDays(env as never, 800, 'usr_1'), { status: 403 });
  });

  it('a brand writes nothing to the status page and empties no platform outbox', async () => {
    const reports = { prepare: () => ({ bind: () => ({ first: async () => null }), first: async () => null }), batch: async () => [] };
    const status = { prepare: () => assert.fail('a brand wrote to STATUS_DB') };
    const env = tenantEnv({ REPORTS_DB: {}, REPORTS_DB__TESTBRAND: reports, STATUS_DB: status, COSTS_DB: {} }, 'testbrand');
    const out = await writeAlertRecipients(env as never, { errors: ['a@testbrand.test'], status: ['a@testbrand.test'], contact: ['a@testbrand.test'] } as never, 'usr_1');
    assert.equal(out.statusMirrored, false);
    assert.equal(sourceDb(env as never, 'status'), undefined);
    assert.equal(sourceDb(env as never, 'costs'), undefined);
  });
});
