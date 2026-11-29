import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Cloudflare} from './cloudflare.ts';
import {authRelease, controlHosts, flushCounters, setFreeze, verifyFreeze} from './controls.ts';
import {zones, type Inventory} from './inventory.ts';

const account = 'a'.repeat(32);
const namespace = 'b'.repeat(32);
const inventory: Inventory = {env: 'qa', zones, excluded: [], workers: [], resources: [
  {kind: 'kv', name: 'APP_CONFIG', id: namespace, bindings: ['APP_CONFIG'], refs: []},
]};

test('uses the existing namespace and verifies harmless probes on all five ingress hosts', async () => {
  const cf = new Cloudflare(account, 'fixture', async (url, options) => {
    assert.match(String(url), new RegExp(namespace + '/bulk$'));
    assert.deepEqual(JSON.parse(String(options?.body)), [{key: 'maintenance:write-freeze', value: 'on'}]);
    return Response.json({success: true, result: {}});
  });
  await setFreeze(cf, [{inventory}], true);
  const hosts: string[] = [];
  await verifyFreeze([{inventory}], true, async (input, options) => {
    const url = new URL(String(input));
    if (options?.method !== 'POST') return Response.json({active: true});
    hosts.push(url.hostname);
    assert.equal(url.pathname, '/public/maintenance-probe');
    return Response.json({code: 'maintenance'}, {status: 503, headers: {'Retry-After': '120'}});
  }, async () => {}, 1);
  assert.deepEqual(hosts, controlHosts('qa'));
  await assert.rejects(verifyFreeze([{inventory}], true, async () => Response.json({active: false}), async () => {}, 1),
    /did not converge/);
});

test('finds the scoped comms namespace, flushes a pending counter and checks it again', async () => {
  const objectId = 'c'.repeat(64);
  const cf = new Cloudflare(account, 'fixture', async input => {
    const path = new URL(String(input)).pathname;
    const result = path.endsWith('/objects') ? [{id: objectId, hasStoredData: true}] :
      [{id: namespace, class: 'WebSocketDurableObject', script: 'al-ummah-now-comms-qa'}];
    return Response.json({success: true, result});
  });
  let pending = 1;
  const operations: string[] = [];
  await flushCounters(cf, {...inventory, workers: [{
    name: 'al-ummah-now-comms-qa', ref: '', account, routes: [], crons: [], durableObjects: [], containers: 0,
    workersAI: false, images: false, rateLimiters: 0, storeSecrets: [],
  }]}, 'fixture-key', async (input, options) => {
    assert.match(String(input), new RegExp(objectId + '$'));
    assert.equal(new Headers(options?.headers).get('X-API-Key'), 'fixture-key');
    operations.push(options!.method!);
    if (options?.method === 'POST') pending--;
    return Response.json({pending});
  });
  assert.deepEqual(operations, ['GET', 'POST', 'GET']);
});

test('Auth merge is head-pinned and its ordinary push release is a resumable gate', async () => {
  const head = 'a'.repeat(40);
  const merged = 'b'.repeat(40);
  const pull = {state: 'OPEN', isDraft: true, mergeable: 'MERGEABLE', baseRefName: 'main',
    headRefName: 'ops/dedicated-cloudflare-config', headRefOid: head,
    statusCheckRollup: [{conclusion: 'SUCCESS'}], mergeCommit: {oid: merged}};
  let conclusion = '';
  let merges = 0;
  const gh = (args: string[]) => {
    if (args[1] === 'view') return JSON.stringify(pull);
    if (args[1] === 'ready') return '';
    if (args[1] === 'merge') {
      assert.deepEqual(args.slice(-4), ['--rebase', '--admin', '--match-head-commit', head]);
      merges++;
      pull.state = 'MERGED';
      return '';
    }
    assert.ok(args.includes(merged));
    return JSON.stringify([{headSha: merged, status: conclusion ? 'completed' : 'in_progress', conclusion}]);
  };
  assert.equal(await authRelease('9', head, gh), 'paused');
  conclusion = 'success';
  assert.equal(await authRelease('9', head, gh), undefined);
  assert.equal(merges, 1);
  conclusion = 'failure';
  await assert.rejects(authRelease('9', head, gh), /stage-to-production release failed/);
});

test('dashboard inventory distinguishes inaccessible lists from confirmed empty lists', async () => {
  const {dashboardSummary} = await import('./discovery.ts');
  const summary = dashboardSummary(inventory, {
    sourceAccount: account, collectedAt: '', issues: [],
    results: {turnstile: [], 'alummahnow.app/dns': []},
  });
  assert.equal(summary.account.access, null);
  assert.equal(summary.account.turnstile, 0);
  assert.equal(summary.zones.find(zone => zone.name === 'alummahnow.app')!.dns, 0);
  assert.equal(summary.zones.find(zone => zone.name === 'alummahnow.app')!.pageRules, null);
});

test('evidence retention applies a one-year target floor and resumes without changing stronger rules', async () => {
  const {ensureEvidenceLock} = await import('./provision.ts');
  let writes = 0;
  const held = {id: 'legal-hold', enabled: true, prefix: '', condition: {type: 'Indefinite'}};
  let rules: unknown[] = [held];
  const cf = new Cloudflare(account, 'fixture', async (_url, options) => {
    if (options?.method === 'PUT') {
      writes++;
      rules = JSON.parse(String(options.body)).rules;
    }
    return Response.json({success: true, result: {rules}});
  });
  for (let i = 0; i < 2; i++) await ensureEvidenceLock(cf, '/fixture/lock', []);
  assert.equal(writes, 1);
  assert.deepEqual(rules[0], held);
  assert.deepEqual((rules[1] as {condition: object}).condition, {type: 'Age', maxAgeSeconds: 31_536_000});
});
