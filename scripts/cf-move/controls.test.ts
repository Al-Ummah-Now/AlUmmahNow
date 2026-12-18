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

test('uses the existing namespace and verifies harmless probes on every ingress host', async () => {
  const cf = new Cloudflare(account, 'fixture', async (url, options) => {
    assert.match(String(url), new RegExp(namespace + '/bulk$'));
    assert.deepEqual(JSON.parse(String(options?.body)), [{key: 'maintenance:write-freeze', value: 'on'}]);
    return Response.json({success: true, result: {}});
  });
  await setFreeze(cf, [{inventory}], true);
  const sealed = new Cloudflare(account, 'fixture', async (_url, options) => {
    assert.deepEqual(JSON.parse(String(options?.body)), [{key: 'maintenance:write-freeze', value: 'sealed'}]);
    return Response.json({success: true, result: {}});
  });
  await setFreeze(sealed, [{inventory}], 'sealed');
  const hosts: string[] = [];
  await verifyFreeze([{inventory}], true, async (input, options) => {
    const url = new URL(String(input));
    if (!options?.method) return Response.json({active: true});
    if (url.pathname === '/public/maintenance-probe') hosts.push(url.hostname);
    else assert.match(url.pathname, /^\/api\/(admin\/import|videos\/tus)\/__cf_move_probe__$/);
    return Response.json({code: 'maintenance'}, {status: 503, headers: {'Retry-After': '120'}});
  }, async () => {}, 1);
  assert.deepEqual(hosts, controlHosts('qa'));
  await assert.rejects(verifyFreeze([{inventory}], true, async () => Response.json({active: false}), async () => {}, 1),
    /did not converge to the requested maintenance state: videos\.api\.qa\.alummahnow\.net, .*profile\.auth\.qa\.alummahnow\.net$/);
  await assert.rejects(verifyFreeze([{inventory}], false, async input => new URL(String(input)).hostname.startsWith('cms.')
    ? Promise.reject(new Error('tls')) : Response.json({active: false}), async () => {}, 1), /state: cms\.qa\.alummahnow\.net$/);
});

test('a release without the maintenance endpoint passes the check that maintenance is off, and only that one', async () => {
  const quiet = async () => {};
  const old = async (input: string | URL | Request) => new URL(String(input)).hostname.startsWith('cms.')
    ? new Response('Page not found', {status: 404}) : Response.json({active: false});
  await assert.rejects(verifyFreeze([{inventory}], false, old, quiet, 1), /state: cms\.qa\.alummahnow\.net$/);
  assert.deepEqual(await verifyFreeze([{inventory}], false, old, quiet, 1, false, true), ['cms.qa.alummahnow.net']);
  // An edge error is not an application without a freeze, and a freeze is never taken on trust.
  const down = async (input: string | URL | Request) => new URL(String(input)).hostname.startsWith('cms.')
    ? new Response('error code: 522', {status: 522}) : Response.json({active: false});
  await assert.rejects(verifyFreeze([{inventory}], false, down, quiet, 1, false, true), /state: cms\.qa\.alummahnow\.net$/);
  await assert.rejects(verifyFreeze([{inventory}], true, async () => new Response('Page not found', {status: 404}), quiet, 1, false, true), /did not converge/);
});

test('a closed source ingress passes the maintenance check; a hostname that still answers must match', async () => {
  const edgeError = async () => new Response('error code: 1016', {status: 530});
  const quiet = async () => {};
  // Without the option an unreachable hostname fails both states.
  await assert.rejects(verifyFreeze([{inventory}], true, edgeError, quiet, 1), /did not converge/);
  await verifyFreeze([{inventory}], true, edgeError, quiet, 1, true);
  await verifyFreeze([{inventory}], false, async () => Promise.reject(new Error('dns')), quiet, 1, true);
  // One hostname is still served by the source and has not taken the freeze: it fails, the dead ones do not.
  const mixed = async (input: string | URL | Request) => new URL(String(input)).hostname.startsWith('cms.')
    ? Response.json({active: false}) : new Response('error code: 1016', {status: 530});
  await assert.rejects(verifyFreeze([{inventory}], true, mixed, quiet, 1, true), /state: cms\.qa\.alummahnow\.net$/);
  await verifyFreeze([{inventory}], false, mixed, quiet, 1, true);
  // A hostname that answers "active" must still refuse the write probes.
  const open = async (_input: string | URL | Request, options?: RequestInit) => options?.method
    ? Response.json({ok: true}) : Response.json({active: true});
  await assert.rejects(verifyFreeze([{inventory}], true, open, quiet, 1, true), /did not converge/);
});

test('control hosts: the sites Worker is probed in production only, where it has an HTTPS host', () => {
  assert.deepEqual(controlHosts('prod'), ['videos.api.alummahnow.net', 'admin.api.alummahnow.net', 'auth.alummahnow.net', 'cms.alummahnow.net',
    'www.alummahnow.net', 'profile.auth.alummahnow.net', 'sites.alummahnow.org']);
  for (const env of ['qa', 'stage'] as const) {
    assert.ok(controlHosts(env).every(host => !host.startsWith('sites.')), env);
    assert.equal(controlHosts(env).length, 6);
  }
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

test('counter flush retries a transient failure but stops at once on a 4xx', async () => {
  const ids = ['d'.repeat(64), 'e'.repeat(64)];
  const cf = new Cloudflare(account, 'fixture', async input => {
    const path = new URL(String(input)).pathname;
    const result = path.endsWith('/objects') ? ids.map(id => ({id, hasStoredData: true})) :
      [{id: namespace, class: 'WebSocketDurableObject', script: 'al-ummah-now-comms-qa'}];
    return Response.json({success: true, result});
  });
  const comms = {...inventory, workers: [{
    name: 'al-ummah-now-comms-qa', ref: '', account, routes: [], crons: [], durableObjects: [], containers: 0,
    workersAI: false, images: false, rateLimiters: 0, storeSecrets: [],
  }]};
  const quiet = () => {};
  let calls = 0;
  await flushCounters(cf, comms, 'fixture-key', async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    if (calls === 2) return new Response('busy', {status: 503});
    return Response.json({pending: 0});
  }, quiet, 8, 3, 0);
  assert.equal(calls, 2 + ids.length * 2);
  let denied = 0;
  await assert.rejects(flushCounters(cf, comms, 'fixture-key', async () => {
    denied++;
    return new Response('no', {status: 401});
  }, quiet, 1, 3, 0), /HTTP 401/);
  assert.equal(denied, 1);

  // A run of 500s longer than the old three tries is ridden out.
  let flaky = 0;
  await flushCounters(cf, comms, 'fixture-key', async () => ++flaky <= 6 ? new Response('err', {status: 500}) : Response.json({pending: 0}),
    quiet, 1, 8, 0);
  assert.equal(flaky, 6 + ids.length * 2);

  // The first failure stops every lane, and the call returns only after all of them stopped (rehearsal 46692290676
  // kept flushing for 16 minutes after QA was thawed).
  ids.push(...['1', '2', '3', '4', '5', '6'].map(c => c.repeat(64)));
  let started = 0;
  let inFlight = 0;
  let after = 0;
  let finished = false;
  await assert.rejects(flushCounters(cf, comms, 'fixture-key', async () => {
    const number = ++started;
    if (finished) after++;
    inFlight++;
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    return number === 1 ? new Response('no', {status: 403}) : Response.json({pending: 0});
  }, quiet, 2, 8, 0).finally(() => { finished = true; }), /HTTP 403/);
  assert.equal(inFlight, 0, 'no call still running');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(after, 0, 'no call after the failure was reported');
  assert.equal(started, 2, 'only the call already running in the other lane finished; the rest were never called');
});

test('Auth merge is head-pinned and its ordinary push release is a resumable gate', async () => {
  const head = 'a'.repeat(40);
  const merged = 'b'.repeat(40);
  const pull = {state: 'OPEN', isDraft: true, mergeable: 'MERGEABLE', baseRefName: 'main',
    headRefName: 'ops/dedicated-cloudflare-config', headRefOid: head, isCrossRepository: false, headRepositoryOwner: {login: 'Al-Ummah-Now'},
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
  const fork = {...pull, state: 'OPEN', isCrossRepository: true, headRepositoryOwner: {login: 'someone'}};
  await assert.rejects(authRelease('9', head, args => args[1] === 'view' ? JSON.stringify(fork) : ''), /does not match approved head and refs/);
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

test('plain secrets use fresh in-memory values, sync QA CI consumers, and delegate OAuth rotations', async () => {
  const {rotatePlainSecrets} = await import('./plain-secrets.ts');
  const writes: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const commands: {bin: string; args: string[]; input?: string}[] = [];
  const cf = new Cloudflare(account, 'fixture', async (input, options) => {
    const path = new URL(String(input)).pathname;
    requests.push(path);
    if (options?.method === 'PUT') writes.push(JSON.parse(String(options.body)));
    return Response.json({success: true, result: {}});
  });
  const plan = {
    env: 'qa' as const, targetDb: 'd'.repeat(36),
    fresh: [
      {worker: 'auth-qa', name: 'SESSION_SECRET'},
      {worker: 'auth-qa', name: 'TEST_PROMOTE_SECRET', gh: [
        {repo: 'Al-Ummah-Now/AlUmmahNow', name: 'TEST_PROMOTE_SECRET_QA'},
        {repo: 'Al-Ummah-Now/AlUmmahNowAuth', name: 'TEST_PROMOTE_SECRET_QA'},
      ]},
    ],
    oauth: [{worker: 'admin-qa', name: 'ADMIN_CLIENT_SECRET', clientId: 'oauth-id', gh: [
      {repo: 'Al-Ummah-Now/AlUmmahNowAuth', name: 'E2E_ADMIN_CLIENT_SECRET'},
    ]}],
  };
  let generated = 0;
  const run = (bin: string, args: string[], input?: string) => {commands.push({bin, args, input});};
  await rotatePlainSecrets(cf, plan, run, () => 'fixture-fresh-' + ++generated);
  assert.ok(requests.slice(0, 2).every(path => path.endsWith('/settings')));
  assert.deepEqual(writes, [
    {name: 'SESSION_SECRET', text: 'fixture-fresh-1', type: 'secret_text'},
    {name: 'TEST_PROMOTE_SECRET', text: 'fixture-fresh-2', type: 'secret_text'},
  ]);
  assert.deepEqual(commands.map(command => command.input), ['fixture-fresh-2', 'fixture-fresh-2', undefined]);
  assert.deepEqual(commands.at(-1)?.args.slice(-8), [
    '--client', 'oauth-id', '--grace', '0', '--worker', 'admin-qa:ADMIN_CLIENT_SECRET',
    '--gh-secret', 'Al-Ummah-Now/AlUmmahNowAuth:E2E_ADMIN_CLIENT_SECRET',
  ]);
  assert.doesNotMatch(JSON.stringify(commands.map(command => command.args)), /fixture-fresh/);
});

test('plain secrets adopt the values CI holds: no GitHub write, the OAuth hash is set in the copied database', async () => {
  const {rotatePlainSecrets, verifyClientSecret, writesActionsSecrets} = await import('./plain-secrets.ts');
  const writes: Record<string, unknown>[] = [];
  const queries: {sql: string; params: unknown[]}[] = [];
  let stored: string | null = 'copied-hash';
  const cf = new Cloudflare(account, 'fixture', async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/query')) {
      const {sql, params} = JSON.parse(String(options?.body)) as {sql: string; params: unknown[]};
      queries.push({sql, params});
      if (sql.startsWith('UPDATE')) stored = String(params[0]);
      const row = sql.includes('enabled') ? {id: 'oauth-id', enabled: 1, client_secret_hash: stored} : {client_secret_hash: stored};
      return Response.json({success: true, result: [{success: true, results: sql.startsWith('UPDATE') ? [] : [row]}]});
    }
    if (options?.method === 'PUT') writes.push(JSON.parse(String(options.body)));
    return Response.json({success: true, result: {}});
  });
  const promote = 'p'.repeat(64);
  const admin = 'a'.repeat(43);
  const plan = {
    env: 'qa' as const, targetDb: 'd'.repeat(36),
    fresh: [
      {worker: 'auth-qa', name: 'SESSION_SECRET'},
      {worker: 'auth-qa', name: 'TEST_PROMOTE_SECRET', gh: [
        {repo: 'Al-Ummah-Now/AlUmmahNow', name: 'TEST_PROMOTE_SECRET_QA'},
        {repo: 'Al-Ummah-Now/AlUmmahNowAuth', name: 'TEST_PROMOTE_SECRET_QA'},
      ]},
    ],
    oauth: [{worker: 'admin-qa', name: 'ADMIN_CLIENT_SECRET', clientId: 'oauth-id', gh: [
      {repo: 'Al-Ummah-Now/AlUmmahNowAuth', name: 'E2E_ADMIN_CLIENT_SECRET'},
    ]}],
  };
  const adopted = {TEST_PROMOTE_SECRET_QA: promote, E2E_ADMIN_CLIENT_SECRET: admin};
  assert.equal(writesActionsSecrets([plan], adopted), false);
  assert.equal(writesActionsSecrets([plan], {TEST_PROMOTE_SECRET_QA: promote}), true);
  await rotatePlainSecrets(cf, plan, () => assert.fail('no command: nothing is written to GitHub'), () => 'fixture-fresh', adopted);
  assert.deepEqual(writes, [
    {name: 'SESSION_SECRET', text: 'fixture-fresh', type: 'secret_text'},
    {name: 'TEST_PROMOTE_SECRET', text: promote, type: 'secret_text'},
    {name: 'ADMIN_CLIENT_SECRET', text: admin, type: 'secret_text'},
  ]);
  const update = queries.find(query => query.sql.startsWith('UPDATE'))!;
  assert.ok(verifyClientSecret(admin, String(update.params[0])));
  assert.equal(update.params[1], 'copied-hash');
  assert.deepEqual(update.params.slice(-2), ['oauth-id', 'copied-hash']);
  assert.doesNotMatch(JSON.stringify(queries), new RegExp(admin));
});

test('an adopted value must cover every GitHub mirror of its secret, and is checked before anything is written', async () => {
  const {adoptedFromEnv, rotatePlainSecrets} = await import('./plain-secrets.ts');
  const cf = new Cloudflare(account, 'fixture', async () => assert.fail('nothing is read or written'));
  const plan = {env: 'stage' as const, targetDb: 'd'.repeat(36), oauth: [], fresh: [{worker: 'auth-stage', name: 'TEST_PROMOTE_SECRET', gh: [
    {repo: 'Al-Ummah-Now/AlUmmahNow', name: 'TEST_PROMOTE_SECRET_STAGE'},
    {repo: 'Al-Ummah-Now/AlUmmahNowAuth', name: 'TEST_PROMOTE_STAGE_OTHER'},
  ]}]};
  await assert.rejects(rotatePlainSecrets(cf, plan, () => assert.fail('unexpected command'), undefined,
    {TEST_PROMOTE_SECRET_STAGE: 's'.repeat(64)}), /every GitHub mirror/);
  assert.deepEqual(adoptedFromEnv({CF_MOVE_ADOPT_TEST_PROMOTE_SECRET_QA: 'q'.repeat(64), CF_MOVE_ADOPT_EMPTY: '', OTHER: 'x'}),
    {TEST_PROMOTE_SECRET_QA: 'q'.repeat(64)});
  assert.throws(() => adoptedFromEnv({CF_MOVE_ADOPT_TEST_PROMOTE_SECRET_QA: 'unset'}), /too short/);
});

test('the adopted OAuth hash has the format Auth verifies', async () => {
  const {hashClientSecret, verifyClientSecret} = await import('./plain-secrets.ts');
  const hash = hashClientSecret('secret-value', Buffer.alloc(16, 7));
  assert.match(hash, /^\$pbkdf2-sha256\$100000\$[\w-]{22}\$[\w-]{43}$/);
  assert.ok(verifyClientSecret('secret-value', hash));
  assert.equal(verifyClientSecret('other', hash), false);
});

test('a Secrets Store consumer of a client secret is rotated into the store, and its Worker is not probed', async () => {
  const {rotatePlainSecrets} = await import('./plain-secrets.ts');
  const probed: string[] = [];
  const cf = new Cloudflare(account, 'fixture', async input => {
    probed.push(new URL(String(input)).pathname);
    return Response.json({success: true, result: {}});
  });
  const commands: string[][] = [];
  await rotatePlainSecrets(cf, {env: 'stage', targetDb: 'd'.repeat(36), fresh: [], oauth: [
    {worker: 'al-ummah-now-mcp-stage', name: 'AGENT_MCP_CLIENT_SECRET', clientId: 'aun-mcp-gateway',
      store: {id: 's'.repeat(32), name: 'mcp-gateway-client-secret-stage'}},
  ]}, (_bin, args) => void commands.push(args), () => assert.fail('nothing is generated here'));
  assert.deepEqual(probed, []);
  assert.deepEqual(commands[0].slice(-6), ['--client', 'aun-mcp-gateway', '--grace', '0', '--store-secret',
    's'.repeat(32) + ':mcp-gateway-client-secret-stage']);
  assert.ok(!commands[0].includes('--worker'));
});

test('plain rotations fail before generation if a target Worker is missing', async () => {
  const {rotatePlainSecrets} = await import('./plain-secrets.ts');
  const cf = new Cloudflare(account, 'fixture', async () => new Response(null, {status: 404}));
  await assert.rejects(rotatePlainSecrets(cf, {env: 'prod', targetDb: 'fake', oauth: [],
    fresh: [{worker: 'target', name: 'SESSION_SECRET'}]}, () => assert.fail('unexpected command'),
    () => assert.fail('unexpected credential')), /404/);
});

test('supplementary read token stays scoped to restricted inventory reads', async () => {
  const {discoveryReader} = await import('./discovery.ts');
  const base = new Cloudflare(account, 'baseline', undefined, undefined, true);
  const extra = new Cloudflare(account, 'supplement', undefined, undefined, true);
  for (const label of ['access', 'alummahnow.net/emailCatchAll', 'alummahnow.net/pageRules', 'alummahnow.net/rulesets', 'alummahnow.net/ruleset/id']) {
    assert.equal(discoveryReader(base, extra, label), extra);
    assert.equal(discoveryReader(base, undefined, label), base);
  }
  assert.equal(discoveryReader(base, extra, 'r2Storage'), base);
  assert.equal(discoveryReader(base, extra, 'alummahnow.net/dns'), base);
  await assert.rejects(extra.write('POST', '/zones', {}), /only permits/);
});

test('every GitHub mirror a QA or stage rotation writes can be adopted on a go-live run', async () => {
  const {readFileSync} = await import('node:fs');
  const source = readFileSync(new URL('./plain-secrets.ts', import.meta.url), 'utf8');
  const workflow = readFileSync(new URL('../../.github/workflows/cf-move.yml', import.meta.url), 'utf8');
  const literal = [...source.matchAll(/\{repo: authRepo, name: '([A-Z0-9_]+)'\}/g)].map(match => match[1]);
  assert.deepEqual(literal.sort(), ['E2E_ADMIN_CLIENT_SECRET', 'E2E_MODERATION_CLIENT_SECRET']);
  const mirrors = [...literal, 'TEST_PROMOTE_SECRET_QA', 'TEST_PROMOTE_SECRET_STAGE'];
  for (const name of mirrors) {
    const line = workflow.split('\n').find(row => row.trim().startsWith(`CF_MOVE_ADOPT_${name}:`));
    assert.ok(line, `cf-move.yml hands no CF_MOVE_ADOPT_${name}`);
    assert.match(line, /inputs\.step == 'go-live'/);
  }
});

test('a fresh rotation resolves repository IDs before and after the config PRs merge', async () => {
  const {targetId} = await import('./plain-secrets.ts');
  const map = {version: 1, env: 'qa', sourceAccount: 'a'.repeat(32), targetAccount: 'b'.repeat(32),
    ids: {'source-store': 'target-store', 'source-db': 'target-db'}} as unknown as Parameters<typeof targetId>[0];
  assert.equal(targetId(map, 'source-store'), 'target-store');
  assert.equal(targetId(map, 'target-store'), 'target-store');
  assert.equal(targetId(map, 'unknown'), undefined);
  assert.equal(targetId(map, undefined), undefined);
  assert.equal(targetId(map, 'toString'), undefined);
});
