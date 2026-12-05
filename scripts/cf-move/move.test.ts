import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { phases, registrarActive, runCutover } from './cutover.ts';
import { dashboardSummary, type Dashboard, type Item } from './discovery.ts';
import { zones, selections, type Inventory } from './inventory.ts';
import { provision, type IdMap } from './provision.ts';
import { rewriteConfig } from './rewrite.ts';
import { verifyStoreNames } from './secrets.ts';

const source = 'a'.repeat(32);
const target = 'b'.repeat(32);
function mocked(fn: (request: {url: URL; method: string; body: unknown}) => Response | Promise<Response>, readOnly = false) {
  return new Cloudflare(target, 'fixture-token', async (input, options) => fn({
    url: new URL(String(input)),
    method: options?.method ?? 'GET',
    body: options?.body ? JSON.parse(String(options.body)) : undefined,
  }), async () => {}, readOnly);
}

function ok(result: unknown, result_info?: object) {
  return Response.json({success: true, result, result_info});
}

const emptyInventory: Inventory = {env: 'qa', zones, excluded: [], resources: [], workers: []};

test('config selection excludes preview builds but includes the actual alummahnow.dev Worker', () => {
  assert.deepEqual(selections('apps/web/wrangler.preview.jsonc', {name: 'al-ummah-now-preview'}), []);
  assert.deepEqual(selections('apps/web/wrangler.jsonc', {name: 'al-ummah-now-dev'}), []);
  assert.equal(selections('apps/dev/wrangler.jsonc', {name: 'al-ummah-now-dev'})[0].env, 'prod');
  assert.equal(selections('wrangler.jsonc', {name: 'app', env: {stage: {}}})[1].name, 'app-stage');
});

test('Cloudflare lists follow pagination and retry reads without exposing the response', async () => {
  let calls = 0;
  const cf = mocked(({url}) => {
    calls++;
    if (calls === 1) return new Response('redacted payload', {status: 429});
    if (url.searchParams.get('page') === '1') return ok([{id: 'one'}], {total_pages: 2});
    return ok([{id: 'two'}], {total_pages: 2});
  });
  assert.deepEqual(await cf.list('/test'), [{id: 'one'}, {id: 'two'}]);
  assert.equal(calls, 3);
  const failures = mocked(() => Response.json({success: false, errors: [{code: 1003, message: 'fixture-token'}]}, {status: 403}));
  await assert.rejects(failures.get('/test'), error => error instanceof Error && /403/.test(error.message) && !error.message.includes('fixture-token'));
});

test('the inventory client forbids mutating requests and permits GraphQL reads', async () => {
  let calls = 0;
  const cf = mocked(({url}) => {
    calls++;
    assert.equal(url.pathname, '/client/v4/graphql');
    return Response.json({data: {viewer: {}}});
  }, true);
  await assert.rejects(cf.write('POST', '/zones', {}), /only permits/);
  await assert.rejects(cf.write('DELETE', '/zones/test'), /only permits/);
  assert.deepEqual((await cf.call('POST', '/graphql', {query: 'query { viewer { __typename } }'})).result, {viewer: {}});
  assert.equal(calls, 1);
});

test('provision creates once and reuses the four resource IDs on retry', async () => {
  const listed: Record<string, Item[]> = {};
  const writes: string[] = [];
  const cf = mocked(({url, method, body}) => {
    const path = url.pathname.split(target)[1];
    if (path === '/r2/buckets/videos-qa') {
      return listed['/r2/buckets'] ? ok(listed['/r2/buckets'][0]) : new Response(null, {status: 404});
    }
    if (method === 'GET') return ok(listed[path] ?? []);
    assert.equal(method, 'POST');
    writes.push(path);
    const row = {...body as Item, id: 'c'.repeat(32), uuid: 'd1-id', queue_id: 'queue-id', sitekey: 'new-site-key'};
    (listed[path] ??= []).push(row);
    return ok(row);
  });
  const i: Inventory = {...emptyInventory, resources: [
    {kind: 'd1', name: 'db-qa', id: 'old-d1', bindings: [], refs: []},
    {kind: 'kv', name: 'AUTH_STORAGE', id: 'old-kv', bindings: [], refs: []},
    {kind: 'r2', name: 'videos-qa', bindings: [], refs: []},
    {kind: 'queue', name: 'jobs-qa', bindings: [], refs: []},
    {kind: 'store', name: 'old-store', id: 'old-store', bindings: [], refs: []},
  ]};
  const d: Dashboard = {sourceAccount: source, collectedAt: 'now', issues: [], results: {
    'd1/db-qa': {}, queues: [{queue_name: 'jobs-qa'}], turnstile: [{name: 'qa', sitekey: 'old-site-key'}],
  }};
  const first = await provision(cf, i, d);
  assert.deepEqual(await provision(cf, i, d), first);
  assert.equal(first.ids['old-d1'], 'd1-id');
  assert.equal(first.queues['jobs-qa'], 'queue-id');
  assert.equal(first.widgets['old-site-key'], 'new-site-key');
  assert.equal(writes.length, 6);
  await assert.rejects(provision(cf, i, {...d, sourceAccount: target}), /separate account/);
});

test('a fresh provision creates a resource newer than the snapshot with the defaults; otherwise it needs source settings', async () => {
  const listed: Record<string, Item[]> = {};
  const cf = mocked(({url, method, body}) => {
    const path = url.pathname.split(target)[1];
    if (method === 'GET') return ok(listed[path] ?? []);
    assert.equal(method, 'POST', 'no settings are patched without source settings');
    const row = {...body as Item, id: 'c'.repeat(32), uuid: 'd1-id', queue_id: 'queue-id'};
    (listed[path] ??= []).push(row);
    return ok(row);
  });
  const i: Inventory = {...emptyInventory, resources: [
    {kind: 'd1', name: 'new-db-qa', id: 'old-d1', bindings: [], refs: []},
    {kind: 'queue', name: 'al-ummah-now-video-pull-qa', bindings: [], refs: []},
  ]};
  const d: Dashboard = {sourceAccount: source, collectedAt: 'now', issues: [], results: {queues: [], turnstile: []}};
  await assert.rejects(provision(cf, {...i, resources: i.resources.slice(1)}, d), /Missing source queue metadata/);
  const map = await provision(cf, i, d, {fresh: true});
  assert.equal(map.queues['al-ummah-now-video-pull-qa'], 'queue-id');
  assert.equal(map.ids['old-d1'], 'd1-id');
});

test('public inventory never exports DNS TXT content or secret values', () => {
  const d: Dashboard = {sourceAccount: source, collectedAt: 'now', issues: [], results: {
    'alummahnow.app/dns': [{type: 'TXT', content: 'private-token'}],
    turnstile: [{secret: 'private-token'}],
  }};
  const summary = dashboardSummary(emptyInventory, d);
  assert.doesNotMatch(JSON.stringify(summary), /private-token/);
  assert.deepEqual(summary.appZoneSignals.dnsTypes, ['TXT']);
});

test('config rewrite translates scoped resource and zone IDs and removes preview bindings', () => {
  const map = (env: IdMap['env']): IdMap => ({
    version: 1, env, targetAccount: target, sourceAccount: source, ids: {old: 'new'}, queues: {}, widgets: {'old-key':'new-key'},
  });
  const result = rewriteConfig('wrangler.jsonc', {
    name: 'worker', account_id: source, env: {stage: {name: 'worker-stage', kv_namespaces: [{id: 'old'}]}, preview: {}},
    routes: [{pattern: 'alummahnow.org/*', zone_id: 'old-zone'}],
    d1_databases: [{database_id: 'old', preview_database_id: 'old-preview'}] as never,
  }, [map('qa'), map('stage'), map('prod')], {'old-zone':'new-zone'});
  assert.equal(result!.account_id, target);
  assert.deepEqual(Object.keys(result!.env!), ['stage']);
  assert.deepEqual(result!.d1_databases, [{database_id: 'new'}]);
  assert.deepEqual(result!.routes, [{pattern: 'alummahnow.org/*', zone_id: 'new-zone'}]);
  assert.throws(() => rewriteConfig('wrangler.jsonc', {name: 'worker', kv_namespaces: [{id: 'other'}]}, [map('prod')], {}), /Unmapped/);
});

test('registrar gate requires all six target-account zones to be active', async () => {
  let calls = 0;
  const cf = mocked(() => {
    calls++;
    return ok(zones.map((name, index) => ({name, account: {id: target}, status: calls === 1 && index === 0 ? 'pending' : 'active'})));
  });
  assert.equal(await registrarActive(cf, 1), 'paused');
  assert.equal(await registrarActive(cf, 1), undefined);
});

type Tasks = Parameters<typeof runCutover>[2];
function fakeTasks(fn: (name: keyof Tasks) => Promise<void | 'paused'>): Tasks {
  return Object.fromEntries(phases.map(name => [name, () => fn(name)])) as Tasks;
}

test('cutover pauses, resumes after registrar and retries only the failed step', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-move-test-'));
  const seen: string[] = [];
  let attempt = 0;
  const tasks = fakeTasks(async name => {
    seen.push(name);
    if (name === 'registrar' && attempt++ === 0) return 'paused';
    if (name === 'qa-deploy-e2e' && attempt === 2) {
      attempt++;
      throw new Error('fixture failure');
    }
  });
  try {
    assert.equal(await runCutover(dir, 'pair', tasks), 'paused');
    assert.deepEqual(seen, phases.slice(0, 5));
    await assert.rejects(runCutover(dir, 'other-pair', tasks), /another account pair/);
    await assert.rejects(runCutover(dir, 'pair', tasks), /fixture failure/);
    assert.equal(await runCutover(dir, 'pair', tasks), 'completed');
    assert.equal(seen.filter(phase => phase === 'freeze').length, 1);
    assert.equal(seen.filter(phase => phase === 'registrar').length, 2);
    assert.equal(seen.filter(phase => phase === 'qa-deploy-e2e').length, 2);
    assert.match(readFileSync(join(dir, 'cutover.jsonl'), 'utf8'), /"event":"paused"/);
  } finally {
    rmSync(dir, {recursive: true});
  }
});

test('store name coverage requires every source name, including unbound ones, active in the target', async () => {
  const map: IdMap = {version: 1, env: 'qa', sourceAccount: source, targetAccount: target, ids: {old: 'new'}, queues: {}, widgets: {}};
  const i: Inventory = {
    ...emptyInventory, resources: [{kind: 'store', name: 'old', id: 'old', bindings: [], refs: []}],
    workers: [{name: 'worker', ref: 'test', account: source, routes: [], crons: [], durableObjects: [],
      containers: 0, images: false, workersAI: false, rateLimiters: 0, storeSecrets: ['KEY', 'OTHER']}],
  };
  const d: Dashboard = {sourceAccount: source, collectedAt: 'now', issues: [], results: {
    'store/old': [{name: 'KEY', scopes: ['workers']}, {name: 'OTHER'}, {name: 'UNBOUND'}],
  }};
  let status = 'pending';
  const read = mocked(({method}) => {
    assert.equal(method, 'GET');
    return ok([{name: 'KEY', status: 'active'}, {name: 'OTHER', status: 'active'}, {name: 'UNBOUND', status}]);
  });
  await assert.rejects(verifyStoreNames(read, i, d, map), /UNBOUND/);
  status = 'active';
  await verifyStoreNames(read, i, d, map);
});

test('dry runs run without credentials and do not call fetch', async () => {
  const {execFileSync, execFile} = await import('node:child_process');
  const {mkdirSync, writeFileSync} = await import('node:fs');
  const {fileURLToPath, pathToFileURL} = await import('node:url');
  const {promisify} = await import('node:util');
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-dry-'));
  try {
    for (const repo of ['AlUmmahNow', 'AlUmmahNowAuth', 'AlUmmahNowCMS', 'AlUmmahNowUI']) {
      const dir = join(directory, repo);
      mkdirSync(dir);
      execFileSync('git', ['init', '-q'], {cwd: dir});
      writeFileSync(join(dir, 'wrangler.qa.jsonc'), '{"name":"worker-qa"}');
      execFileSync('git', ['add', 'wrangler.qa.jsonc'], {cwd: dir});
    }
    const injected = join(directory, 'offline.mjs');
    writeFileSync(injected, 'globalThis.fetch = async () => { throw new Error("network forbidden"); };');
    const cli = new URL('./cli.ts', import.meta.url);
    const call = promisify(execFile);
    const {stdout} = await call(process.execPath, ['--experimental-strip-types', '--no-warnings',
      '--import', pathToFileURL(injected).href, fileURLToPath(cli),
      'provision', '--env', 'qa', '--dry-run', '--repos-dir', directory]);
    assert.equal(JSON.parse(stdout).step, 'provision');
    assert.equal(JSON.parse(stdout).environments[0].resources[0].name, 'worker-qa');
    await assert.rejects(call(process.execPath, ['--experimental-strip-types', '--no-warnings',
      fileURLToPath(cli), 'provision', '--env', 'qa'], {env: {
        ...process.env, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: 'fixture',
        CF_MOVE_SOURCE_API_TOKEN: 'fixture', CF_MOVE_SOURCE_ACCOUNT_ID: source,
        CF_MOVE_TARGET_API_TOKEN: '', CF_MOVE_TARGET_ACCOUNT_ID: target,
      }}), /CF_MOVE_TARGET_API_TOKEN/);
  } finally {
    rmSync(directory, {recursive: true});
  }
});
