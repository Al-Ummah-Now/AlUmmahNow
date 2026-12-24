import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { disableScheduledWorkflows, restoreScheduledWorkflows, scheduledWorkflowInventory } from './controls.ts';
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

test('SaaS leaves a zone alone when its source had no custom hostname', async () => {
  const paths: string[] = [];
  const cf = new Cloudflare(dst, 'test', async url => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path.includes('custom_hostnames')) return Response.json({success: false, errors: [{code: 1404}]}, {status: 403});
    return respond({name: 'alummahnow.org', account: {id: dst}, status: 'active'});
  });
  const snapshot = {collectedAt: '', sourceAccount: src, issues: [], results: {'alummahnow.org/customHostnames': []}};
  await activateSaas(cf, snapshot, {'old': {name: 'alummahnow.org', id: 'new'}}, async () => {}, 1);
  assert.ok(paths.every(path => !path.includes('custom_hostnames')), paths.join(', '));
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

test('freeze and thaw disable, cancel queued runs, and restore GitHub-scheduled workflows after maintenance is off', async () => {
  const {freeze, thaw} = await import('./cutover.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cf-move-wf-'));
  try {
    const qaWorkflows = [
      {id: 101, path: '.github/workflows/e2e-run-users-sweep.yml', state: 'active'},
      {id: 102, path: '.github/workflows/bunny-qa-status.yml', state: 'active'},
      {id: 103, path: '.github/workflows/qa-cleanup.yml', state: 'disabled_manually'},
      {id: 104, path: '.github/workflows/cleanup-pr-previews.yml', state: 'active'},
      {id: 105, path: '.github/workflows/secrets-check.yml', state: 'active'},
    ];
    const disabledCalls: string[] = [];
    const enabledCalls: string[] = [];
    const cancelledCalls: string[] = [];
    let sweepPolls = 0;

    const ghStub = (args: string[]) => {
      const endpoint = args.at(-1)!;
      if (args[1] === '--method' && endpoint.endsWith('/disable')) {
        disabledCalls.push(endpoint);
        return '';
      }
      if (args[1] === '--method' && endpoint.endsWith('/enable')) {
        enabledCalls.push(endpoint);
        return '';
      }
      if (args[1] === '--method' && endpoint.endsWith('/cancel')) {
        cancelledCalls.push(endpoint);
        return '';
      }
      if (endpoint.includes('/actions/workflows?')) {
        assert.match(endpoint, /^repos\/Al-Ummah-Now\/AlUmmahNow\//, 'never touches cross-repo scheduled workflows');
        return JSON.stringify({workflows: qaWorkflows});
      }
      if (endpoint.includes('/runs?')) {
        if (endpoint.includes('/101/runs')) {
          sweepPolls++;
          return JSON.stringify({
            workflow_runs: sweepPolls === 1
              ? [{id: 999, status: 'in_progress'}, {id: 1000, status: 'queued'}]
              : [{id: 999, status: 'completed'}, {id: 1000, status: 'completed'}],
          });
        }
        return JSON.stringify({workflow_runs: []});
      }
      throw new Error('Unexpected gh call: ' + args.join(' '));
    };

    const cf = new Cloudflare(src, 'source-fixture', async () => respond({}));
    const entry = {inventory: empty, dashboard: {sourceAccount: src, collectedAt: '', issues: [], results: {queues: []}}};
    const effects: string[] = [];
    await freeze(cf, [entry], {
      activate: async () => { effects.push('activate'); },
      verify: async () => { effects.push('verify'); },
      seal: async () => { effects.push('seal'); },
      flush: async () => { effects.push('flush'); },
      disableWorkflows: async () => {
        effects.push('disable-workflows');
        await disableScheduledWorkflows(dir, 'qa', ['qa'], ghStub, async () => {}, () => {});
      },
    }, async () => {}, async () => {});

    assert.deepEqual(effects, ['activate', 'verify', 'disable-workflows', 'seal', 'flush', 'verify']);
    assert.deepEqual(cancelledCalls, [
      'repos/Al-Ummah-Now/AlUmmahNow/actions/runs/999/cancel',
      'repos/Al-Ummah-Now/AlUmmahNow/actions/runs/1000/cancel',
    ]);
    assert.equal(sweepPolls, 2, 'cancels queued/running runs and waits until they complete');
    assert.equal(disabledCalls.length, 4, 'skips already-disabled qa-cleanup.yml and never calls other repos');

    const thawEffects: string[] = [];
    await thaw(cf, [entry], {
      deactivate: async () => { thawEffects.push('deactivate'); },
      verify: async () => { thawEffects.push('verify-off'); },
      restoreWorkflows: async () => {
        thawEffects.push('restore-workflows');
        await restoreScheduledWorkflows(dir, 'qa', ghStub, () => {});
      },
    });
    assert.deepEqual(thawEffects, ['deactivate', 'verify-off', 'restore-workflows'], 'turns off maintenance before restoring scheduled workflows');
    assert.equal(enabledCalls.length, 4, 'restores only the workflows freeze disabled');

    // Verify gh error messages name GitHub operations + workflow path rather than "Auth GitHub"
    await assert.rejects(
      disableScheduledWorkflows(dir, 'qa', ['qa'], (args) => {
        if (args.includes('--method')) throw new Error('exit 1');
        return JSON.stringify({workflows: qaWorkflows});
      }, async () => {}, () => {}),
      /Could not disable scheduled workflow Al-Ummah-Now\/AlUmmahNow:.+e2e-run-users-sweep\.yml/,
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('every mutating scheduled workflow in AlUmmahNow is registered for freeze', () => {
  const safeReadOnlyOrLocal = new Set(['codeql.yml', 'local-e2e.yml', 'player-e2e.yml', 'prod-errors-routine.yml', 'rtmp-relay.yml', 'seo-crawl.yml']);
  assert.ok(
    scheduledWorkflowInventory.every(item => item.repo === 'Al-Ummah-Now/AlUmmahNow'),
    'scheduledWorkflowInventory stays scoped to AlUmmahNow so freeze/thaw needs no cross-repo actions:write token',
  );
  const dir = join(import.meta.dirname, '..', '..', '.github', 'workflows');
  const registered = new Set(
    scheduledWorkflowInventory
      .filter(item => item.repo === 'Al-Ummah-Now/AlUmmahNow')
      .map(item => item.path.split('/').at(-1)!),
  );
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.yml')) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    if (/^\s*schedule:/m.test(text)) {
      assert.ok(
        registered.has(file) || safeReadOnlyOrLocal.has(file),
        `${file} has a schedule: trigger; add it to scheduledWorkflowInventory or safeReadOnlyOrLocal`,
      );
    }
  }
});

test('cf-move workflow grants actions:write only to the run job and falls back to github.token for GH_TOKEN', () => {
  const text = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'cf-move.yml'), 'utf8');
  assert.match(text, /^permissions:\n  contents: read\n/m);
  assert.match(text, /^  run:\n[\s\S]*?    permissions:\n      contents: read\n      actions: write\n/m);
  const matches = text.match(/GH_TOKEN: \$\{\{ secrets\.CF_MOVE_GH_TOKEN \|\| github\.token \}\}/g) ?? [];
  assert.equal(matches.length, 2, 'Run step and Cleanup step both fall back to github.token when CF_MOVE_GH_TOKEN is unset');
});

test('assertThawEligible requires frozen.json, freezing.json, or cutover.json and cleanupInterruptedFreezes thaws all marked envs', async () => {
  const {assertThawEligible, cleanupInterruptedFreezes, freezeMarker, rehearsalMarker} = await import('./cutover.ts');
  const dir = mkdtempSync(join(tmpdir(), 'cf-move-thaw-'));
  try {
    mkdirSync(join(dir, 'qa'), {recursive: true});
    mkdirSync(join(dir, 'stage'), {recursive: true});
    mkdirSync(join(dir, 'prod'), {recursive: true});

    assert.throws(() => assertThawEligible(dir, 'qa'), /no frozen\.json, freezing\.json, or cutover\.json marker found/);

    writeFileSync(join(dir, 'qa', 'frozen.json'), '{}');
    assertThawEligible(dir, 'qa');

    assert.throws(() => assertThawEligible(dir, 'stage'), /no frozen\.json/);
    writeFileSync(freezeMarker(dir, 'stage'), '{}');
    assertThawEligible(dir, 'stage');

    assert.throws(() => assertThawEligible(dir, 'prod'), /no frozen\.json/);
    writeFileSync(join(dir, 'cutover.json'), '{}');
    assertThawEligible(dir, 'prod');
    // cutover.json without env defaults to prod; it must NOT unlock stage/qa
    rmSync(freezeMarker(dir, 'stage'), {force: true});
    assert.throws(() => assertThawEligible(dir, 'stage'), /no frozen\.json/);
    writeFileSync(join(dir, 'cutover.json'), JSON.stringify({env: 'stage'}));
    assertThawEligible(dir, 'stage');
    assert.throws(() => assertThawEligible(dir, 'prod'), /no frozen\.json/);

    // cleanupInterruptedFreezes checks freezing.json for every env (plus qa/rehearsal-active.json)
    rmSync(freezeMarker(dir, 'stage'), {force: true});
    writeFileSync(rehearsalMarker(dir), '{}');
    writeFileSync(freezeMarker(dir, 'stage'), '{}');
    writeFileSync(freezeMarker(dir, 'prod'), '{}');
    const thawed: string[] = [];
    const logs: string[] = [];
    const result = await cleanupInterruptedFreezes(dir, async selected => { thawed.push(selected); }, line => logs.push(line));
    assert.deepEqual(result, ['qa', 'stage', 'prod']);
    assert.deepEqual(thawed, ['qa', 'stage', 'prod']);
    assert.equal(existsSync(rehearsalMarker(dir)), false);
    assert.equal(existsSync(freezeMarker(dir, 'stage')), false);
    assert.equal(existsSync(freezeMarker(dir, 'prod')), false);
    assert.equal(logs.length, 3);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
