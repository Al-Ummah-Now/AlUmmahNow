/**
 * The Cloudflare billing model (COST-GAPS) reconciled against the owner's invoice for
 * 2026-10-23 → 2026-11-21: total $262.51 after the account's included usage.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { billLine, billMonth, CF_METER_KEYS, CF_METERS, CF_PRODUCT_METERS, cfMeterOfBillingName, containerEgressGroup, includedInMonth, toMeterUnit, type CfMeterKey } from '../src/cost-billing.ts';

/** Total usage per invoice line, as the invoice printed it (CPU at the precision its $37.52 implies). */
const INVOICE_USAGE: Partial<Record<CfMeterKey, number>> = {
  d1_rows_written: 110.46e6,
  r2_class_b: 160.98e6,
  logs_events: 102.75e6,
  workers_cpu_ms: 1.906e9,
  r2_class_a: 6.62e6,
  workers_requests: 60.73e6,
  kv_writes: 1.62e6,
  kv_lists: 1.69e6,
  queues_operations: 9.73e6,
  logpush_requests: 42.35e6,
  do_storage_writes: 1.64e6,
  do_storage_reads: 4.01e6,
  do_requests: 3.96e6,
  r2_storage_gb: 11.75,
  kv_deletes: 0.18792e6,
  kv_storage_gb: 0.06,
  d1_storage_gb: 1,
  browser_hours: 1.36,
  kv_reads: 5.58e6,
  do_gb_seconds: 44.06e3,
  d1_rows_read: 19.39e9,
};

const INVOICE_LINES: Partial<Record<CfMeterKey, number>> = {
  d1_rows_written: 61,
  r2_class_b: 54.36,
  logs_events: 49.8,
  workers_cpu_ms: 37.52,
  r2_class_a: 27,
  workers_requests: 15.3,
  kv_writes: 5,
  kv_lists: 5,
  queues_operations: 3.6,
  logpush_requests: 1.65,
  do_storage_writes: 1,
  do_storage_reads: 0.8,
  do_requests: 0.45,
  r2_storage_gb: 0.03,
};

test('the invoice of 2026-10-23 → 11-21 reconciles line by line and to $262.51', () => {
  const bill = billMonth(INVOICE_USAGE);
  for (const line of bill.lines) assert.equal(line.cost, INVOICE_LINES[line.key] ?? 0, `${line.key}`);
  assert.equal(bill.total, 262.51);
  // At list price, before allowances and rounding, the same usage costs more
  assert.ok(bill.listTotal > bill.total);
});

test('a meter is billed in whole units once past its allowance', () => {
  assert.equal(billLine('kv_writes', 1e6).cost, 0);
  assert.equal(billLine('kv_writes', 1e6 + 1).cost, 5);
  assert.equal(billLine('r2_class_a', 6.62e6).billable, 5.62e6);
  // Float noise right at a step is not billed as one more unit
  assert.equal(billLine('d1_rows_written', 50e6 + 0.1e6 + 0.2e6 - 0.3e6 + 1e6).cost, 1);
});

test('meters Cloudflare does not bill cost nothing, and bad input counts as no usage', () => {
  assert.equal(CF_METERS.analytics_engine_writes.billed, false);
  assert.equal(billLine('analytics_engine_writes', 500e6).cost, 0);
  assert.equal(billLine('workers_requests', Number.NaN).cost, 0);
  assert.equal(billLine('workers_requests', -5).used, 0);
});

test('Browser Run past its 10 free hours, Images past 5,000 transformations', () => {
  assert.equal(billLine('browser_hours', 12.2).cost, 0.27);
  assert.equal(billLine('images_transformations', 5001).cost, 0.5);
});

/**
 * The owner's Cloudflare bill of 2026-12-01 (every line, the $0.00 ones too). The printed totals are
 * rounded (1.68M), so the usage here is the precision each charge implies: $33.10 is 1.655M billable
 * vCPU-seconds past the 22,500 included.
 */
const BILL_2026_12: Partial<Record<CfMeterKey, number>> = {
  containers_vcpu_s: 1_677_500,
  containers_memory_gib_s: 6_586_000,
  containers_disk_gb_s: 10.98e6,
  r2_class_a: 1.35033e6,
  workers_cpu_ms: 100.99e6,
  r2_storage_gb: 36.27,
  queues_operations: 1.33957e6,
  do_storage_reads: 1.06239e6,
  containers_egress_na_eu_gb: 441.34,
  containers_egress_other_gb: 42.74,
  images_transformations: 19,
  artifacts_operations: 1,
  do_storage_gb: 0,
  do_sql_storage_gb: 0,
  do_storage_deletes: 25.97e3,
  do_storage_writes: 357.69e3,
  do_rows_read: 192.02e3,
  do_rows_written: 149.35e3,
  do_requests: 741.87e3,
  do_gb_seconds: 92.45e3,
  kv_reads: 1.09e6,
  kv_writes: 149.96e3,
  kv_deletes: 247.76e3,
  kv_lists: 5.89e3,
  kv_storage_gb: 0.01,
  d1_rows_read: 2.59e9,
  d1_rows_written: 6.67e6,
  d1_storage_gb: 0.2,
  r2_class_b: 5.85e6,
  logs_events: 2.87e6,
  logpush_requests: 86.5e3,
  workers_requests: 4.36e6,
  workers_ai_neurons: 232.52e3,
};

const BILL_2026_12_LINES: Partial<Record<CfMeterKey, number>> = {
  containers_vcpu_s: 33.1,
  containers_memory_gib_s: 16.24,
  r2_class_a: 4.5,
  workers_cpu_ms: 1.42,
  containers_disk_gb_s: 0.72,
  r2_storage_gb: 0.41,
  queues_operations: 0.4,
  do_storage_reads: 0.2,
};

test('the bill of 2026-12-01 reconciles line by line, containers included, and to $56.99', () => {
  const bill = billMonth(BILL_2026_12);
  for (const line of bill.lines) assert.equal(line.cost, BILL_2026_12_LINES[line.key] ?? 0, `${line.key}`);
  assert.equal(bill.total, 56.99);
  // Every line the bill printed is a meter of the model
  for (const k of Object.keys(BILL_2026_12)) assert.ok(k in CF_METERS, k);
});

test('containers: the included seconds match the bill (375 vCPU-min, 25 GiB-h, 200 GB-h) and bill by the second', () => {
  assert.equal(billLine('containers_vcpu_s', 1_677_500).billable, 1_655_000);
  assert.equal(billLine('containers_memory_gib_s', 6_586_000).billable, 6_496_000);
  assert.equal(billLine('containers_disk_gb_s', 10.98e6).billable, 10.26e6);
  assert.equal(CF_METERS.containers_vcpu_s.price, 0.00002);
  assert.equal(CF_METERS.containers_memory_gib_s.price, 0.0000025);
  assert.equal(CF_METERS.containers_disk_gb_s.price, 0.00000007);
  // Egress: free up to 1 TB in North America and Europe, then $0.025/GB
  assert.equal(billLine('containers_egress_na_eu_gb', 1000).cost, 0);
  assert.equal(billLine('containers_egress_na_eu_gb', 1100).cost, 2.5);
  assert.equal(billLine('containers_egress_other_gb', 600).cost, 4);
});

test('a half cent rounds up like the invoice: 27 GB-months of R2 at $0.015 is $0.41', () => {
  assert.equal(billLine('r2_storage_gb', 37).cost, 0.41);
});

test('Workers AI: the 10,000 free Neurons are per day, so a busy day bills even in a quiet month', () => {
  assert.equal(includedInMonth('workers_ai_neurons', 31), 310_000);
  // 232.52K in a month, never 10K on one day: nothing billed
  assert.equal(billLine('workers_ai_neurons', 232.52e3, { daysInMonth: 30 }).cost, 0);
  // The same month with one 60K day: 50K past that day's allowance = 50 × $0.011
  const daily = [60_000, ...Array.from({ length: 29 }, () => 5_000)];
  const line = billLine('workers_ai_neurons', daily.reduce((a, b) => a + b, 0), { daysInMonth: 30, daily: { workers_ai_neurons: daily } });
  assert.equal(line.billable, 50_000);
  assert.equal(line.cost, 0.55);
});

test('container egress is priced by where the container ran', () => {
  assert.equal(containerEgressGroup('enam'), 'na_eu');
  assert.equal(containerEgressGroup('weur', 'FRA'), 'na_eu');
  assert.equal(containerEgressGroup('oc', 'SYD'), 'oc_kr_tw');
  assert.equal(containerEgressGroup('apac', 'ICN'), 'oc_kr_tw');
  assert.equal(containerEgressGroup('apac', 'SIN'), 'other');
  assert.equal(containerEgressGroup('sam'), 'other');
  assert.equal(containerEgressGroup(''), 'na_eu');
});

test('every line name on the 2026-12-01 bill maps to its meter', () => {
  const names: [string, CfMeterKey][] = [
    ['Container vCPU', 'containers_vcpu_s'],
    ['Container Memory GiB-s', 'containers_memory_gib_s'],
    ['R2 Class A ops', 'r2_class_a'],
    ['Workers CPU ms', 'workers_cpu_ms'],
    ['Container Disk GB-s', 'containers_disk_gb_s'],
    ['R2 storage', 'r2_storage_gb'],
    ['Queues standard ops', 'queues_operations'],
    ['DO storage reads', 'do_storage_reads'],
    ['Container Egress, North America + Europe', 'containers_egress_na_eu_gb'],
    ['Container Egress, everywhere else', 'containers_egress_other_gb'],
    ['Container Egress, Oceania, Korea, Taiwan', 'containers_egress_oc_kr_tw_gb'],
    ['Regular Twitch Neurons', 'workers_ai_neurons'],
    ['Images Transformed', 'images_transformations'],
    ['Artifacts Operations', 'artifacts_operations'],
    ['DO Storage', 'do_storage_gb'],
    ['DO SQL Storage', 'do_sql_storage_gb'],
    ['DO Storage Deletes', 'do_storage_deletes'],
    ['DO Storage Writes', 'do_storage_writes'],
    ['DO Rows Read', 'do_rows_read'],
    ['DO Rows Written', 'do_rows_written'],
    ['DO Compute Requests', 'do_requests'],
    ['DO Compute Duration', 'do_gb_seconds'],
    ['KV Reads', 'kv_reads'],
    ['KV Writes', 'kv_writes'],
    ['KV Deletes', 'kv_deletes'],
    ['KV Lists', 'kv_lists'],
    ['KV Storage', 'kv_storage_gb'],
    ['D1 Rows Read', 'd1_rows_read'],
    ['D1 Rows Written', 'd1_rows_written'],
    ['D1 Storage', 'd1_storage_gb'],
    ['R2 Class B', 'r2_class_b'],
    ['Observability Logs', 'logs_events'],
    ['Logpush-enabled Workers requests', 'logpush_requests'],
    ['Workers Standard Requests', 'workers_requests'],
    ['Durable Objects Rows Read', 'do_rows_read'],
  ];
  for (const [name, key] of names) assert.equal(cfMeterOfBillingName(name), key, name);
  assert.equal(cfMeterOfBillingName('Stream Minutes Stored'), null);
});

test('billable usage in other units is turned into the meter unit', () => {
  assert.equal(toMeterUnit('containers_vcpu_s', 375, 'vCPU-Minutes'), 22_500);
  assert.equal(toMeterUnit('containers_memory_gib_s', 25, 'GiB-Hours'), 90_000);
  assert.equal(toMeterUnit('containers_egress_na_eu_gb', 2e9, 'Bytes'), 2);
  assert.equal(toMeterUnit('kv_reads', 5, 'Requests'), 5);
});

test('every measured or estimated meter maps to exactly one product in CF_PRODUCT_METERS', () => {
  const seen = new Map<string, string[]>();
  for (const [product, meters] of Object.entries(CF_PRODUCT_METERS)) {
    for (const m of meters) {
      assert.ok(m in CF_METERS, `${product}.${m} is a meter`);
      seen.set(m, [...(seen.get(m) ?? []), product]);
    }
  }
  for (const k of CF_METER_KEYS) {
    const products = seen.get(k) ?? [];
    if (CF_METERS[k].source === 'none') assert.equal(products.length, 0, `${k} has no product`);
    else assert.equal(products.length, 1, `${k} maps to one product: ${products.join(', ')}`);
  }
  assert.ok((CF_PRODUCT_METERS.workers as readonly string[]).includes('images_transformations'));
});
