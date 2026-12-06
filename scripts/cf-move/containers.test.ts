import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { aiBilledUsd, assertSelect, avgInstances, buckets, containerReport, envOf, isOurs } from './containers.ts';

const GIB = 1024 ** 3;

test('usage rows become per-app day buckets at list price; other applications are dropped', () => {
  const names = new Map([['a1', 'al-ummah-now-media-transcoder']]);
  const rows = [
    // One standard-4 allocated for a whole day, 1 vCPU-hour used
    { dimensions: { applicationId: 'a1', date: '2026-12-01' }, sum: { cpuTimeSec: 3600, allocatedMemory: 12 * GIB * 86_400, allocatedDisk: 20e9 * 86_400, txBytes: 0 } },
    { dimensions: { applicationId: 'other', date: '2026-12-01' }, sum: { cpuTimeSec: 1e9, allocatedMemory: 1e18, allocatedDisk: 0 } },
  ];
  const [b, ...rest] = buckets(rows, names, (r) => r.dimensions.date);
  assert.equal(rest.length, 0);
  assert.equal(b!.app, 'al-ummah-now-media-transcoder');
  // 3600 × 0.00002 + 12 × 86400 × 0.0000025 + 20 × 86400 × 0.00000007
  assert.ok(Math.abs(b!.usd - (0.072 + 2.592 + 0.12096)) < 1e-9, String(b!.usd));
  assert.ok(Math.abs(avgInstances(b!.memoryGibS, 'standard-4', 86_400) - 1) < 1e-9);
});

test('Workers AI bills only the neurons past each day\'s free 10,000', () => {
  assert.equal(aiBilledUsd(9_999), 0);
  assert.equal(aiBilledUsd(10_000), 0);
  assert.ok(Math.abs(aiBilledUsd(1_010_000) - 11) < 1e-9);
});

test('only a single SELECT reaches D1', () => {
  assert.equal(assertSelect('SELECT 1'), 'SELECT 1');
  assert.throws(() => assertSelect('DELETE FROM x'));
  assert.throws(() => assertSelect('SELECT 1; DROP TABLE x'));
  assert.throws(() => assertSelect('  update x set y = 1'));
});

test('names: ours by prefix, env by suffix', () => {
  assert.equal(isOurs('al-ummah-now-media-qa-transcoder'), true);
  assert.equal(isOurs('someone-elses-app'), false);
  assert.equal(envOf('al-ummah-now-media-qa-transcoder'), 'qa');
  assert.equal(envOf('al-ummah-now-media-stage-transcoder'), 'stage');
  assert.equal(envOf('al-ummah-now-media-transcoder'), 'production');
});

test('the report asks usage for our applications only, reads nothing else and writes nothing', async () => {
  const calls: { method: string; url: string; body?: string }[] = [];
  const fake = (async (url: URL, init: RequestInit) => {
    calls.push({ method: String(init.method), url: String(url), body: init.body as string | undefined });
    const path = new URL(url).pathname;
    if (path.endsWith('/containers/applications')) {
      return Response.json({ success: true, result: [
        { id: 'ours1', name: 'al-ummah-now-media-transcoder', instance_type: 'standard-4', max_instances: 3371 },
        { id: 'theirs', name: 'someone-elses-app', max_instances: 99 },
      ], result_info: { total_pages: 1 } });
    }
    if (path.endsWith('/instances')) return Response.json({ success: true, result: [{ state: 'running' }, { state: 'running' }] });
    if (path.endsWith('/graphql')) {
      return Response.json({ data: { viewer: { accounts: [{ c: [{ dimensions: { applicationId: 'ours1', date: '2026-12-02', datetimeHour: '2026-12-02T03:00:00Z' }, sum: { cpuTimeSec: 60, allocatedMemory: 12 * GIB * 3600, allocatedDisk: 0 } }] }] } } });
    }
    return Response.json({ success: false, errors: [{ code: 404 }] }, { status: 404 });
  }) as unknown as typeof fetch;
  const lines: string[] = [];
  const account = new Cloudflare('a'.repeat(32), 'test', fake, async () => undefined, true);
  await containerReport(account, 'test', (l) => lines.push(l), new Date('2026-12-06T12:00:00Z'));
  assert.ok(calls.every((c) => c.method === 'GET' || c.url.endsWith('/graphql')), 'only GETs and analytics queries');
  assert.ok(!calls.some((c) => c.url.includes('theirs')), 'no call names another project\'s application');
  for (const c of calls.filter((c) => c.url.endsWith('/graphql'))) assert.deepEqual(JSON.parse(c.body!).variables.apps, ['ours1']);
  const out = lines.join('\n');
  assert.match(out, /1 al-ummah application\(s\); 1 other application\(s\)/);
  assert.match(out, /running 2/);
  assert.doesNotMatch(out, /someone-elses-app/);
  assert.doesNotMatch(out, /a{32}/, 'no account id in the public log');
});

test('a refused analytics query says why', async () => {
  const fake = (async () => Response.json({ data: null, errors: [{ message: 'time range is too large' }] })) as unknown as typeof fetch;
  const account = new Cloudflare('b'.repeat(32), 'test', fake, async () => undefined, true);
  await assert.rejects(account.call('POST', '/graphql', { query: 'query { viewer { zones { x } } }' }), /time range is too large/);
});

test('usage is asked for no further back than Cloudflare keeps it (4 weeks 4 days)', async () => {
  const { analyticsSince } = await import('./containers.ts');
  assert.equal(analyticsSince(new Date('2026-12-06T06:00:00Z')).toISOString().slice(0, 10), '2026-11-05');
  assert.equal(analyticsSince(new Date('2026-12-31T06:00:00Z')).toISOString().slice(0, 10), '2026-11-30');
  assert.equal(analyticsSince(new Date('2026-12-01T06:00:00Z')).toISOString().slice(0, 10), '2026-11-01');
});
