/**
 * COSTS-ACCURACY ledger helpers: provenance order, plans, the URL filter and summing lines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessOfRefusal, cfAccountOfDay, costFilterQuery, ledgerLinesFor, parseCostFilter, plansOfRatePlans, resolvePlan, shortAccountId, sumLedgerLines, weakestProvenance, type CostLedgerLine } from '../src/cost-ledger.ts';

test('a total is only as sure as its least sure part', () => {
  assert.equal(weakestProvenance(['final', 'measured']), 'measured');
  assert.equal(weakestProvenance(['final', 'estimate', 'measured']), 'estimate');
  assert.equal(weakestProvenance(['final', 'no_access']), 'no_access');
  assert.equal(weakestProvenance(['final', 'final']), 'final');
});

test('days before 2026-12-05 ran on the old account; ids are shortened for Connections', () => {
  assert.equal(cfAccountOfDay('2026-12-04'), 'old');
  assert.equal(cfAccountOfDay('2026-12-05'), 'current');
  assert.equal(shortAccountId('0e4b6e7f9faf280c3c9bf95995edc64f'), '0e4b6e7f…edc64f');
});

test('refusals read as a reason and the missing permission', () => {
  assert.deepEqual(accessOfRefusal(403, 'Containers list answered HTTP 403', 'containers'), { reason: 'missing_permission', permission: 'containers' });
  assert.deepEqual(accessOfRefusal(401, 'answered HTTP 401', 'analytics'), { reason: 'invalid', permission: null });
  assert.deepEqual(accessOfRefusal(null, 'Cloudflare GraphQL returned empty accounts (wrong account for this token)', 'analytics'), { reason: 'wrong_account', permission: null });
  assert.deepEqual(accessOfRefusal(null, 'not authorized for that account', 'analytics'), { reason: 'wrong_account', permission: null });
  assert.deepEqual(accessOfRefusal(403, 'account '.repeat(5000) + 'x', 'analytics'), { reason: 'missing_permission', permission: 'analytics' });
});

test('plans: the admin setting wins, then the API, else unknown', () => {
  assert.deepEqual(plansOfRatePlans(['workers_paid', 'cf_free']), { workers_paid: true, r2_paid: false });
  const detected = { access: 'ok' as const, at: '2026-12-06T03:30:00Z', ratePlans: ['cf_free'], plans: { workers_paid: false } };
  assert.equal(resolvePlan('workers_paid', {}, detected).source, 'api');
  assert.equal(resolvePlan('workers_paid', {}, detected).on, false);
  const admin = resolvePlan('workers_paid', { workers_paid: { on: true, by: 'u1', byName: 'Owner', at: '2026-12-06T04:00:00Z' } }, detected);
  assert.deepEqual([admin.on, admin.source, admin.byName], [true, 'admin', 'Owner']);
  assert.deepEqual(resolvePlan('workers_paid', {}, { ...detected, access: 'no_billing_read' }), { on: null, source: 'unknown', by: null, byName: null, at: null });
});

test('the URL filter: unknown values read as all, a product only under Cloudflare', () => {
  assert.deepEqual(parseCostFilter({ vendor: 'cloudflare', product: 'workers_ai' }), { vendor: 'cloudflare', product: 'workers_ai' });
  assert.deepEqual(parseCostFilter({ vendor: 'bunny', product: 'workers_ai' }), { vendor: 'bunny', product: null });
  assert.deepEqual(parseCostFilter({ vendor: 'nope' }), { vendor: null, product: null });
  assert.deepEqual(parseCostFilter({ vendor: ['deepl', 'x'] }), { vendor: 'deepl', product: null });
  assert.equal(costFilterQuery('cloudflare', 'workers_ai'), '?vendor=cloudflare&product=workers_ai');
  assert.equal(costFilterQuery('resend', 'workers_ai'), '?vendor=resend');
  assert.equal(costFilterQuery(null), '');
});

const line = (id: CostLedgerLine['id'], vendor: CostLedgerLine['vendor'], days: CostLedgerLine['days']): CostLedgerLine => ({
  id,
  vendor,
  days,
  mtd: days.reduce((s, d) => s + d.usd, 0),
  today: days[days.length - 1]!.usd,
  projected: 10,
  provenance: weakestProvenance(days.map((d) => d.provenance)),
  todayProvenance: days[days.length - 1]!.provenance,
  meters: [],
  access: [],
  source: 'x',
});

test('lines sum per day; a day is complete only when every part is', () => {
  const lines = [
    line('workers', 'cloudflare', [{ day: '2026-12-01', usd: 1.01, provenance: 'final', complete: true }, { day: '2026-12-02', usd: 0.5, provenance: 'measured', complete: false }]),
    line('bunny', 'bunny', [{ day: '2026-12-01', usd: 2, provenance: 'measured', complete: false }, { day: '2026-12-02', usd: 1, provenance: 'measured', complete: false }]),
    line('workers_ai', 'cloudflare', [{ day: '2026-12-01', usd: 0, provenance: 'final', complete: true }, { day: '2026-12-02', usd: 0.25, provenance: 'estimate', complete: false }]),
  ];
  assert.deepEqual(ledgerLinesFor(lines, 'cloudflare', null).map((l) => l.id), ['workers', 'workers_ai']);
  assert.deepEqual(ledgerLinesFor(lines, 'cloudflare', 'workers_ai').map((l) => l.id), ['workers_ai']);
  assert.equal(ledgerLinesFor(lines, null, null).length, 3);
  const cf = sumLedgerLines(ledgerLinesFor(lines, 'cloudflare', null), ['2026-12-01', '2026-12-02']);
  assert.deepEqual(cf.days, [
    { day: '2026-12-01', usd: 1.01, provenance: 'final', complete: true },
    { day: '2026-12-02', usd: 0.75, provenance: 'estimate', complete: false },
  ]);
  assert.equal(cf.provenance, 'estimate');
  assert.equal(cf.projected, 20);
});
