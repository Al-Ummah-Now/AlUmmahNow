/**
 * Admin-managed vendor and Cloudflare rates (cost-rates.ts): the built-in baseline and schedule
 * (R2 storage $0.015 → $0.0185 on 2027-03-15), admin overrides and scheduled changes, strict input
 * validation, the effective meters through billMonth, and the media prices derived from one map.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { billLine, billMonth, CF_METER_KEYS, CF_METERS } from '../src/cost-billing.ts';
import {
  COST_RATE_BASELINE,
  COST_RATE_KEYS,
  COST_RATES_MAX_SCHEDULED,
  COST_RATES_R2_KEY,
  DEFAULT_SCHEDULED_RATES,
  costRateGroup,
  costRatesView,
  effectiveCfMeters,
  mediaPricesFromRates,
  parseCostRatesSetting,
  resolveCostRates,
  validateCostRatesInput,
  type CostRatesSetting,
} from '../src/cost-rates.ts';

test('the baseline is every Cloudflare meter at its list price, plus the plan fee and the media vendors', () => {
  for (const k of CF_METER_KEYS) assert.equal(COST_RATE_BASELINE[k], CF_METERS[k].price, k);
  assert.equal(COST_RATE_BASELINE.workers_paid_base_usd, 5);
  assert.equal(COST_RATE_BASELINE.bunny_regions, 2);
  assert.equal(COST_RATE_BASELINE.bunny_delivery_gb_low, 0.005);
  assert.equal(COST_RATE_BASELINE.bunny_delivery_gb_high, 0.01);
  assert.equal(COST_RATE_KEYS.length, new Set(COST_RATE_KEYS).size);
  for (const k of COST_RATE_KEYS) assert.ok(['storage', 'compute', 'ai_media', 'delivery'].includes(costRateGroup(k)), k);
  assert.equal(COST_RATES_R2_KEY, 'ops/cost-rates.json');
});

test('R2 storage moves to $0.0185 on 2027-03-15 by the built-in schedule', () => {
  assert.deepEqual(DEFAULT_SCHEDULED_RATES[0]?.rates, { r2_storage_gb: 0.0185 });
  assert.equal(resolveCostRates('2026-12-08').r2_storage_gb, 0.015);
  assert.equal(resolveCostRates('2027-03-14').r2_storage_gb, 0.015);
  assert.equal(resolveCostRates('2027-03-15').r2_storage_gb, 0.0185);
  assert.equal(resolveCostRates('2027-03-15T23:59:59.000Z').r2_storage_gb, 0.0185);
  assert.equal(resolveCostRates('2028-01-01', null).r2_storage_gb, 0.0185);
  // Nothing else moves
  assert.equal(resolveCostRates('2027-03-15').r2_class_a, 4.5);
});

test('an admin override wins at once, over the built-in schedule too', () => {
  const s: CostRatesSetting = { overrides: { workers_requests: 0.25, r2_storage_gb: 0.02 }, scheduled: [] };
  assert.equal(resolveCostRates('2026-12-08', s).workers_requests, 0.25);
  assert.equal(resolveCostRates('2026-12-08', s).r2_storage_gb, 0.02);
  assert.equal(resolveCostRates('2027-06-01', s).r2_storage_gb, 0.02);
  assert.equal(resolveCostRates('2026-12-08', s).kv_reads, 0.5);
});

test('admin scheduled changes apply from their date, oldest first, after the overrides', () => {
  const s: CostRatesSetting = {
    overrides: { d1_rows_written: 2 },
    scheduled: [
      { effectiveDate: '2027-02-01', rates: { d1_rows_written: 1.5, r2_storage_gb: 0.017 } },
      { effectiveDate: '2027-01-01', rates: { d1_rows_written: 1.2 } },
      { effectiveDate: '2027-04-01', rates: { r2_storage_gb: 0.016 }, note: 'negotiated' },
    ],
  };
  assert.equal(resolveCostRates('2026-12-31', s).d1_rows_written, 2);
  assert.equal(resolveCostRates('2027-01-15', s).d1_rows_written, 1.2);
  assert.equal(resolveCostRates('2027-02-01', s).d1_rows_written, 1.5);
  assert.equal(resolveCostRates('2027-03-14', s).r2_storage_gb, 0.017);
  // The built-in change does not undo an admin schedule already in force
  assert.equal(resolveCostRates('2027-03-15', s).r2_storage_gb, 0.017);
  assert.equal(resolveCostRates('2027-04-01', s).r2_storage_gb, 0.016);
});

test('the stored setting is read leniently: junk is dropped, never thrown', () => {
  assert.deepEqual(parseCostRatesSetting(null), { overrides: {}, scheduled: [] });
  assert.deepEqual(parseCostRatesSetting('{not json'), { overrides: {}, scheduled: [] });
  const parsed = parseCostRatesSetting(
    JSON.stringify({
      overrides: { workers_requests: 0.31, nope: 1, kv_reads: -1, kv_writes: 'x', bunny_regions: 3 },
      scheduled: [{ effectiveDate: '2027-13-01', rates: { kv_reads: 1 } }, { effectiveDate: '2027-05-01', rates: { kv_reads: 0.6 }, note: '  hi  ' }, 'junk'],
      updatedAt: '2026-12-08T00:00:00.000Z',
      updatedBy: 'u1',
    }),
  );
  assert.deepEqual(parsed.overrides, { workers_requests: 0.31, bunny_regions: 3 });
  assert.deepEqual(parsed.scheduled, [{ effectiveDate: '2027-05-01', rates: { kv_reads: 0.6 }, note: 'hi' }]);
  assert.equal(parsed.updatedBy, 'u1');
});

test('PUT input is validated strictly', () => {
  const ok = validateCostRatesInput({ overrides: { r2_storage_gb: 0.016, kv_reads: null }, scheduled: [{ effectiveDate: '2027-06-01', rates: { r2_class_a: 5 }, note: 'Cloudflare notice' }] });
  assert.deepEqual(ok, { overrides: { r2_storage_gb: 0.016 }, scheduled: [{ effectiveDate: '2027-06-01', rates: { r2_class_a: 5 }, note: 'Cloudflare notice' }] });
  const bad = (input: unknown, re: RegExp) => {
    const out = validateCostRatesInput(input);
    assert.equal(typeof out, 'string', JSON.stringify(input));
    assert.match(out as string, re);
  };
  bad(null, /object/);
  bad([], /object/);
  bad({ overrides: { r2_storage_gb: -0.01 } }, /negative/);
  bad({ overrides: { r2_storage_gb: Number.NaN } }, /number/);
  bad({ overrides: { r2_storage_gb: 1e6 } }, /at most/);
  bad({ overrides: { r2_storage_gb: '0.02' } }, /number/);
  bad({ overrides: { made_up: 1 } }, /unknown rate/);
  bad({ overrides: { bunny_regions: 2.5 } }, /whole number/);
  bad({ extra: 1 }, /Unknown field/);
  bad({ scheduled: {} }, /list/);
  bad({ scheduled: [{ effectiveDate: '2027-02-30', rates: { kv_reads: 1 } }] }, /date/);
  bad({ scheduled: [{ effectiveDate: '2027/02/01', rates: { kv_reads: 1 } }] }, /date/);
  bad({ scheduled: [{ effectiveDate: '2027-02-01', rates: {} }] }, /at least one/);
  bad({ scheduled: [{ effectiveDate: '2027-02-01', rates: { kv_reads: 1 }, note: 'x'.repeat(201) }] }, /200/);
  bad({ scheduled: Array.from({ length: COST_RATES_MAX_SCHEDULED + 1 }, () => ({ effectiveDate: '2027-02-01', rates: { kv_reads: 1 } })) }, /At most 50/);
});

test('effective meters carry the day\'s prices, and billMonth bills with them', () => {
  const s: CostRatesSetting = { overrides: { kv_writes: 10 }, scheduled: [] };
  const meters = effectiveCfMeters('2027-03-15', s);
  assert.equal(meters.r2_storage_gb.price, 0.0185);
  assert.equal(meters.r2_storage_gb.included, CF_METERS.r2_storage_gb.included);
  assert.equal(meters.kv_writes.price, 10);
  // 110 GB-months: 100 billable at $0.0185
  assert.equal(billLine('r2_storage_gb', 110, { meters }).cost, 1.85);
  assert.equal(billLine('r2_storage_gb', 110).cost, 1.5);
  const bill = billMonth({ kv_writes: 2.5e6, r2_storage_gb: 110 }, { meters });
  assert.equal(bill.lines.find((l) => l.key === 'kv_writes')?.cost, 20);
  assert.equal(bill.total, 21.85);
  // Without meters: the built-in prices, unchanged
  assert.equal(billMonth({ kv_writes: 2.5e6, r2_storage_gb: 110 }).total, 11.5);
});

test('media prices come from the same rate map', () => {
  const p = mediaPricesFromRates(resolveCostRates('2026-12-08'));
  assert.ok(Math.abs(p.containerInstanceSecond - (4 * 0.00002 + 12 * 0.0000025 + 20 * 0.00000007)) < 1e-15);
  assert.equal(p.containerSecond, p.containerInstanceSecond);
  assert.equal(p.r2GbMonth, 0.015);
  assert.equal(p.r2ClassAPerMillion, 4.5);
  assert.equal(p.r2ClassBPerMillion, 0.36);
  assert.equal(p.r2EgressGb, 0);
  assert.equal(p.bunnyStorageGbMonthPerRegion, 0.01);
  assert.equal(p.bunnyRegions, 2);
  assert.equal(p.bunnyEgressGb, 0.01);
  assert.equal(mediaPricesFromRates(resolveCostRates('2027-03-15')).r2GbMonth, 0.0185);
  const custom = mediaPricesFromRates(resolveCostRates('2026-12-08', { overrides: { containers_vcpu_s: 0.00004, bunny_egress_gb: 0.02 }, scheduled: [] }));
  assert.ok(Math.abs(custom.containerInstanceSecond - (4 * 0.00004 + 12 * 0.0000025 + 20 * 0.00000007)) < 1e-15);
  assert.equal(custom.bunnyEgressGb, 0.02);
});

test('the view says the effective rates, the built-in defaults and the built-in schedule', () => {
  const v = costRatesView({ overrides: { kv_reads: 0.7 }, scheduled: [] }, new Date('2027-03-20T10:00:00Z'));
  assert.equal(v.effectiveDate, '2027-03-20');
  assert.equal(v.effective.kv_reads, 0.7);
  assert.equal(v.defaults.kv_reads, 0.5);
  assert.equal(v.defaults.r2_storage_gb, 0.0185);
  assert.equal(v.defaultScheduled.length, 1);
});
