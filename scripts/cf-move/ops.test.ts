import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { activateSaas } from './dns.ts';
import { type Inventory, zones } from './inventory.ts';
import { rebuildDerived, reportDlq, secretRotation } from './ops.ts';

const src = '1'.repeat(32);
const dst = '2'.repeat(32);
const respond = (result: unknown) => Response.json({success: true, result});
const empty: Inventory = {env: 'qa', zones, workers: [], resources: [], excluded: []};

test('rotates four deployment secrets with stdin and retains the organization allowlist', () => {
  const rotations: string[][] = [];
  const values: Array<string | undefined> = [];
  const rotate = secretRotation('fixture-admin', (program, args, options) => {
    assert.equal(program, 'gh');
    assert.equal(options?.env?.GH_TOKEN, 'fixture-admin');
    if (args[0] === 'api') {
      if (args[1].includes('/repositories?')) return 'AlUmmahNowUI\nAlUmmahNow';
      return '{"visibility":"selected"}';
    }
    rotations.push(args);
    values.push(options?.input);
    return '';
  });
  rotate({account: dst, token: 'fixture-cloudflare'});
  assert.equal(rotations.length, 4);
  assert.deepEqual(rotations[0].slice(-4), ['--visibility', 'selected', '--repos', 'AlUmmahNow,AlUmmahNowUI']);
  assert.deepEqual(rotations[1].slice(-2), ['--repo', 'Al-Ummah-Now/AlUmmahNowAuth']);
  assert.deepEqual(values, [dst, dst, 'fixture-cloudflare', 'fixture-cloudflare']);
  assert.doesNotMatch(rotations.flat().join(' '), /fixture-cloudflare/);
});

test('credential rotation checks scope before any write and rejects unconfigured org access', () => {
  assert.throws(() => secretRotation(''), /ORG_ADMIN_TOKEN/);
  let calls = 0;
  assert.throws(() => secretRotation('fixture', (_, args) => {
    calls++;
    assert.equal(args[0], 'api');
    return calls === 1 ? '{"visibility":"selected"}' : 'OtherProject';
  }), /scope/);
  assert.equal(calls, 2);
});

test('DLQ reporting uses the existing Errors route, verifies persistence and resumes without duplicating', async () => {
  let seen = false;
  let posts = 0;
  const inventory: Inventory = {...empty, resources: [
    {kind: 'd1', name: 'al-ummah-now-reports-qa', id: 'reports', refs: [], bindings: []},
    {kind: 'queue', name: 'jobs-dlq-qa', policy: 'dlq', refs: [], bindings: []},
  ]};
  const cf = new Cloudflare(src, 'test', async (_url, request) => {
    assert.equal(JSON.parse(String(request?.body)).params[0], 'cf-move:case:jobs-dlq-qa');
    return respond([{success: true, results: seen ? [{status: 'open'}] : []}]);
  });
  const ingest: typeof fetch = async (url, request) => {
    assert.equal(url, 'https://admin.api.qa.alummahnow.net/internal/errors');
    assert.equal(new Headers(request?.headers).get('X-API-Key'), 'test-internal');
    const [event] = JSON.parse(String(request?.body)).events;
    assert.equal(event.action.source, 'dlq');
    assert.match(event.ref, /^ERR-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    posts++;
    seen = true;
    return new Response(null, {status: 202});
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await reportDlq(cf, inventory, 'jobs-dlq-qa', 2, 'case', 'test-internal', ingest);
  }
  assert.equal(posts, 1);
});

test('derived data uses existing search and feed scripts and verifies both snapshot namespaces', async () => {
  const commands: string[][] = [];
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/schedules')) {
      if (request?.method === 'GET') return respond({schedules: []});
      assert.deepEqual(JSON.parse(String(request?.body)), [{cron: '*/5 * * * *'}]);
      return respond({schedules: [{cron: '*/5 * * * *'}]});
    }
    if (path.includes('/feed-target/')) return respond([{name: 'feed:ar:head'}, {name: 'feed:en:head'}]);
    assert.match(path, /snapshot-target/);
    return respond([{name: 'v1:/api/public/example'}]);
  });
  const inventory: Inventory = {...empty, resources: [
    {kind: 'kv', name: 'FEED', id: 'feed-source', refs: [], bindings: []},
    {kind: 'kv', name: 'CONTENT_SNAPSHOT', id: 'snapshot-source', refs: [], bindings: []},
  ], workers: [{
    name: 'al-ummah-now-www-qa', ref: 'fixture', crons: ['*/5 * * * *'], routes: [],
    containers: 0, workersAI: false, images: false, rateLimiters: 0, durableObjects: [], storeSecrets: [], account: undefined,
  }]};
  await rebuildDerived('/work', inventory, cf, {
    version: 1, env: 'qa', sourceAccount: src, targetAccount: dst,
    ids: {'feed-source': 'feed-target', 'snapshot-source': 'snapshot-target'}, queues: {}, widgets: {},
  }, 'test-target', 'test-key', (bin, args, options) => {
    assert.equal(options?.env?.CLOUDFLARE_ACCOUNT_ID, dst);
    commands.push([bin, ...args]);
    return '';
  });
  assert.deepEqual(commands, [
    ['bash', 'apps/api-videos/scripts/search-backfill.sh', 'https://videos.api.qa.alummahnow.net'],
    ['node', '--experimental-strip-types', 'scripts/release/feed-format.ts', '--env', 'qa'],
  ]);
});

test('SaaS creates each host once and reports certificate validation failure for safe retry', async () => {
  let created = 0;
  let active = false;
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('fallback_origin')) return respond({status: 'active'});
    if (!path.endsWith('custom_hostnames')) return respond({name: 'alummahnow.com', account: {id: dst}, status: 'active'});
    if (request?.method === 'POST') created++;
    const host = {hostname: 'site.example', status: 'active', ssl: {status: active ? 'active' : 'pending_validation'}};
    return respond(request?.method === 'POST' ? host : created ? [host] : []);
  });
  const snapshot = {collectedAt: '', sourceAccount: src, issues: [], results: {
    'alummahnow.com/customHostnames': [{hostname: 'site.example', ssl: {method: 'http', type: 'dv'}}],
  }};
  const map = {'old': {name: 'alummahnow.com', id: 'new'}};
  await assert.rejects(activateSaas(cf, snapshot, map, async () => {}, 1), /TLS are still pending/);
  active = true;
  await activateSaas(cf, snapshot, map, async () => {}, 1);
  assert.equal(created, 1);
});

test('freeze drains producers before pausing consumers and verifies durable flush last', async () => {
  const {freeze} = await import('./cutover.ts');
  const effects: string[] = [];
  let samples = 0;
  let scheduled = true;
  const cf = new Cloudflare(src, 'source-fixture', async (url, request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/schedules')) {
      if (request?.method === 'GET') return respond({schedules: scheduled ? [{cron: '*/5 * * * *'}] : []});
      scheduled = false;
      effects.push('disable-crons');
      assert.deepEqual(JSON.parse(String(request?.body)), []);
      return respond({});
    }
    if (path.endsWith('/metrics')) {
      return respond({backlog_count: path.includes('/dead/') ? 4 : samples++ === 0 ? 1 : 0});
    }
    if (request?.method === 'GET') return respond({settings: {delivery_paused: true}});
    assert.equal(request?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(request?.body)), {settings: {delivery_paused: true}});
    effects.push(path.endsWith('/dead') ? 'pause-dlq' : 'pause-work');
    return respond({});
  });
  const inventory: Inventory = {...empty, resources: [
    {kind: 'queue', name: 'jobs', refs: [], bindings: []},
    {kind: 'queue', name: 'jobs-dlq', policy: 'dlq', refs: [], bindings: []},
  ], workers: [{
    name: 'worker-qa', ref: 'fixture', crons: ['*/5 * * * *'], routes: [],
    containers: 0, workersAI: false, images: false, rateLimiters: 0, durableObjects: [], storeSecrets: [], account: undefined,
  }]};
  await freeze(cf, [{inventory, dashboard: {
    sourceAccount: src, collectedAt: '', issues: [],
    results: {
      queues: [{queue_name: 'jobs', queue_id: 'work'}, {queue_name: 'jobs-dlq', queue_id: 'dead'}],
      'schedules/worker-qa': {schedules: [{cron: '*/5 * * * *'}]},
    },
  }}], {
    activate: async () => { effects.push('maintenance-on'); },
    verify: async () => { effects.push('verify-maintenance'); },
    seal: async () => { effects.push('seal-error-ingest'); },
    flush: async () => { effects.push('flush-durable-counters'); },
  }, async (i, queue, count) => {
    assert.equal(i.env, 'qa');
    assert.equal(queue, 'jobs-dlq');
    assert.equal(count, 4);
    effects.push('report-dlq');
  }, async () => {});
  assert.deepEqual(effects, ['maintenance-on', 'verify-maintenance', 'disable-crons', 'report-dlq', 'seal-error-ingest', 'pause-work',
    'pause-dlq', 'flush-durable-counters', 'verify-maintenance']);
});

test('freeze rejects a new dashboard-only cron before activating maintenance', async () => {
  const {freeze} = await import('./cutover.ts');
  const cf = new Cloudflare(src, 'source-fixture', async (url, request) => {
    assert.match(new URL(String(url)).pathname, /worker-qa\/schedules$/);
    assert.equal(request?.method, 'GET');
    return respond({schedules: [{cron: '*/5 * * * *'}]});
  });
  const inventory: Inventory = {...empty, workers: [{
    name: 'worker-qa', ref: 'fixture', crons: [], routes: [],
    containers: 0, workersAI: false, images: false, rateLimiters: 0, durableObjects: [], storeSecrets: [], account: undefined,
  }]};
  const unexpected = async () => { assert.fail('Source mutation before cron drift was checked'); };
  await assert.rejects(freeze(cf, [{inventory, dashboard: {
    sourceAccount: src, collectedAt: '', issues: [], results: {'schedules/worker-qa': {schedules: []}},
  }}], {activate: unexpected, verify: unexpected, seal: unexpected, flush: unexpected}, unexpected), /cron settings changed/);
});

test('updates release manifest and CI ID literals without rewriting other text', async () => {
  const {replaceReleaseIds} = await import('./rewrite.ts');
  const oldDb = 'a0000000-0000-0000-0000-00000000000a';
  const newDb = 'b0000000-0000-0000-0000-00000000000b';
  const sample = `one="${oldDb}"\nother="${oldDb}-test"\naccount=${src}\n`;
  assert.equal(replaceReleaseIds(sample, {[oldDb]: newDb, [src]: dst}),
    `one="${newDb}"\nother="${oldDb}-test"\naccount=${dst}\n`);
});
