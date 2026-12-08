/**
 * Admin-managed rates (Costs → Settings → Rates, cost_settings 'rates'): the collector prices each
 * resource-day and each container day at that day's rates, the built-in schedule included (R2
 * storage $0.0185 from 2027-03-15), and falls back to the built-in rates when nothing is set.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveCostRates, type CostRatesSetting } from '@al-ummah/shared-types';
import { ManifestIndex, manifestFor } from '../src/manifest';
import { normalize } from '../src/normalize';
import { rollupDay, upsertHourly } from '../src/store';
import { dayCost, loadRatesSetting, PRICES } from '../src/pricing';
import { containerAppDays, priceContainers, type ContainerAppDay } from '../src/products';
import { sqliteD1 } from './d1-sqlite';

const GB = 1024 ** 3;
const setting: CostRatesSetting = { overrides: { workers_requests: 0.6, containers_vcpu_s: 0.00004 }, scheduled: [{ effectiveDate: '2027-01-01', rates: { d1_rows_written: 2 } }] };

describe('dayCost at the day\'s rates', () => {
  it('uses the built-in rates without a setting, and the admin\'s with one', () => {
    assert.equal(dayCost('worker', { requests: 1e6, cpu_ms: 0 }), PRICES.workerRequestPerMillion);
    assert.equal(dayCost('worker', { requests: 1e6, cpu_ms: 0 }, resolveCostRates('2026-12-08', setting)), 0.6);
  });

  it('follows effective dates: R2 storage moves on 2027-03-15, an admin schedule on its own date', () => {
    const stored = { stored_bytes: 30 * GB };
    assert.equal(dayCost('r2', stored, resolveCostRates('2027-03-14')), 0.015);
    assert.equal(dayCost('r2', stored, resolveCostRates('2027-03-15')), 0.0185);
    assert.equal(dayCost('d1', { writes: 1e6 }, resolveCostRates('2026-12-31', setting)), 1);
    assert.equal(dayCost('d1', { writes: 1e6 }, resolveCostRates('2027-01-01', setting)), 2);
  });
});

describe('priceContainers at the day\'s rates', () => {
  const app: ContainerAppDay = { day: '2026-12-08', app: 'al-ummah-now-media-transcoder', env: 'production', vcpuS: 1000, memoryGibS: 0, diskGbS: 0, egressGb: { na_eu: 0, oc_kr_tw: 0, other: 0 }, cost: 0 };
  it('prices each app\'s usage with the setting', () => {
    assert.equal(priceContainers('2026-12-08', [app])[0]!.cost, 0.02);
    assert.equal(priceContainers('2026-12-08', [app], setting)[0]!.cost, 0.04);
    assert.equal(priceContainers('2026-12-08', [app], null)[0]!.cost, 0.02);
  });
  it('prices the per-app days with the setting too', () => {
    const rows = [{ dimensions: { applicationId: 'x', date: '2026-12-08', region: 'weur', location: 'AMS' }, sum: { cpuTimeSec: 1000, allocatedMemory: 0, allocatedDisk: 0, txBytes: 0 } }];
    const apps = new Map([['x', 'al-ummah-now-media-transcoder']]);
    assert.equal(containerAppDays('2026-12-08', rows as never, apps)[0]!.cost, 0.02);
    assert.equal(containerAppDays('2026-12-08', rows as never, apps, setting)[0]!.cost, 0.04);
  });
});

describe('the rollup reads cost_settings rates', () => {
  const HOUR = '2026-12-08T10:00:00Z';
  const worker = { dimensions: { scriptName: 'al-ummah-now-production', datetimeHour: HOUR, status: 'success' }, sum: { requests: 1_000_000, errors: 0, subrequests: 0, cpuTimeUs: 0 }, quantiles: { cpuTimeP50: 0, cpuTimeP99: 0 } };
  const costOf = async (db: ReturnType<typeof sqliteD1>) =>
    (await db.prepare("SELECT cost_usd FROM ops_daily WHERE resource_id = 'worker:al-ummah-now-production'").first<{ cost_usd: number }>())!.cost_usd;

  it('defaults cleanly when unset, then re-prices with the stored setting', async () => {
    const db = sqliteD1();
    const { rows } = normalize({ workers: [worker] }, new ManifestIndex(manifestFor(['production'])));
    await upsertHourly(db, rows, new Date(HOUR));
    assert.equal(await loadRatesSetting(db), null);
    await rollupDay(db, '2026-12-08', new Date(HOUR));
    const builtIn = await costOf(db);
    await db.prepare("INSERT INTO cost_settings (key, value, updated_by, updated_at) VALUES ('rates', ?, 'u1', ?)").bind(JSON.stringify(setting), HOUR).run();
    assert.deepEqual((await loadRatesSetting(db))?.overrides, setting.overrides);
    await rollupDay(db, '2026-12-08', new Date(HOUR));
    assert.ok(Math.abs((await costOf(db)) - builtIn - 0.3) < 1e-6, 'requests at $0.60 instead of $0.30 a million');
  });

  it('a missing database or table is the built-in rates', async () => {
    assert.equal(await loadRatesSetting(undefined), null);
    const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('no such table: cost_settings'); } }) }) };
    assert.equal(await loadRatesSetting(broken as never), null);
  });
});
