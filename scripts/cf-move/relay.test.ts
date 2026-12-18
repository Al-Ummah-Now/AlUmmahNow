import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Cloudflare } from './cloudflare.ts';
import type { Dashboard } from './discovery.ts';
import { zones, type Inventory } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { assertRelayVerified, catalogVarBytes, cleanupRelay, maxBatch, workerConfig, pendingPath, relayPlan, reportPath, runRelay, type RelayDeps, type RelayPlan, type Side } from './relay.ts';
import worker from './relay-worker.mjs';

const sourceAccount = 'a'.repeat(32);
const targetAccount = 'b'.repeat(32);
const sourceStore = 'f8eddc9944d041919ed8dc7d08d32308';
const targetStore = 'c'.repeat(32);
const marker = 'VALUE-' + randomBytes(6).toString('hex');
const sourceValues: Record<string, string> = {
  AUTH_KEY: marker + '-auth \ná',
  ENCRYPTION_KEY: marker + '-enc\r\n',
  UNBOUND_KEY: marker + '-unbound "quoted"',
  WEBHOOK_KEY: marker + '-hook\u0000end',
};
const allValues = () => Object.values(sourceValues);
const credentials = {digestKey: 'd'.repeat(64), relayAuth: 'e'.repeat(64)};
const migrationToken = 'fixture-target-migration-token';
const storeGroupId = '9'.repeat(32);

const workerRow = (storeSecrets: string[]) => ({
  name: 'worker-qa', ref: 'fixture', account: sourceAccount, routes: [], crons: [], durableObjects: [],
  containers: 0, images: false, workersAI: false, rateLimiters: 0, storeSecrets,
});
const inventory: Inventory = {
  env: 'qa', zones, excluded: [],
  resources: [{kind: 'store', name: sourceStore, id: sourceStore, bindings: [], refs: []}],
  workers: [workerRow(['AUTH_KEY', 'ENCRYPTION_KEY', 'WEBHOOK_KEY'])],
};
const dashboard: Dashboard = {sourceAccount, collectedAt: 'now', issues: [], results: {
  ['store/' + sourceStore]: Object.keys(sourceValues).map(name => ({name, scopes: ['workers'], comment: name === 'AUTH_KEY' ? 'auth' : undefined})),
}};
const map: IdMap = {version: 1, env: 'qa', sourceAccount, targetAccount, ids: {[sourceStore]: targetStore}, queues: {}, widgets: {}};

type Deployed = { side: Side; name: string; config: {secrets_store_secrets: {binding: string; secret_name: string; store_id: string}[]; vars: Record<string, string>}; secrets: Record<string, string> };
type Cloud = {
  target: Map<string, {id: string; value: string; scopes?: unknown}>;
  workers: Map<string, Deployed>;
  writes: {method: string; name: string}[];
  wrangler: string[][];
  bulkFiles: string[];
  logs: string[];
  failWrite?: (name: string) => boolean;
  corrupt?: (name: string) => boolean;
  failDeploy?: (side: Side) => boolean;
  failSourceRead?: (name: string) => boolean;
  tokens: Map<string, {value: string; policies: unknown[]; expires_on: string}>;
  minted: string[];
  revoked: string[];
  failMint?: boolean;
  groups?: {id: string; name: string; scopes: string[]}[];
  widenToken?: boolean;
  masked: string[];
};
let cloud: Cloud;
let directory: string;
const realFetch = globalThis.fetch;

function envelope(result: unknown, status = 200) {
  return Response.json({success: status < 400, result, errors: status < 400 ? [] : [{code: 1001, message: 'fixture error'}]}, {status});
}

// The Cloudflare API as the relay Worker sees it: Secrets Store writes in the target account.
async function secretsStoreApi(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const base = `/client/v4/accounts/${targetAccount}/secrets_store/stores/${targetStore}/secrets`;
  const bearer = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '');
  assert.ok([...cloud.tokens.values()].some(token => token.value === bearer), 'relay Worker must use the minted token');
  assert.notEqual(bearer, migrationToken);
  const body = JSON.parse(String(init?.body));
  if (init?.method === 'POST' && url.pathname === base) {
    assert.ok(Array.isArray(body) && body.length === 1);
    const [{name, value, scopes, comment}] = body;
    assert.deepEqual(scopes, ['workers']);
    assert.equal(typeof comment, 'string');
    cloud.writes.push({method: 'POST', name});
    if (cloud.failWrite?.(name)) return envelope(null, 500);
    if (cloud.target.has(name)) return envelope(null, 409);
    const id = randomBytes(16).toString('hex');
    cloud.target.set(name, {id, value: cloud.corrupt?.(name) ? value + 'x' : value, scopes});
    return envelope([{id, name, status: 'active'}]);
  }
  if (init?.method === 'PATCH' && url.pathname.startsWith(base + '/')) {
    const id = url.pathname.slice(base.length + 1);
    const entry = [...cloud.target.entries()].find(([, row]) => row.id === id);
    if (!entry) return envelope(null, 404);
    cloud.writes.push({method: 'PATCH', name: entry[0]});
    if (cloud.failWrite?.(entry[0])) return envelope(null, 500);
    entry[1].value = cloud.corrupt?.(entry[0]) ? body.value + 'x' : body.value;
    return envelope({id, name: entry[0], status: 'active'});
  }
  return envelope(null, 404);
}

// Management API as the CLI sees it: store listing, workers.dev subdomains, script lookups and account tokens.
function client(account: string, token: string) {
  return new Cloudflare(account, token, async (input, init) => {
    const url = new URL(String(input));
    const bearer = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '');
    const tokens = `/client/v4/accounts/${account}/tokens`;
    if (url.pathname.startsWith(tokens)) {
      assert.equal(account, targetAccount, 'tokens are minted in the target account only');
      const rest = url.pathname.slice(tokens.length);
      if (rest === '/verify') {
        const entry = [...cloud.tokens].find(([, row]) => row.value === bearer);
        return entry ? envelope({id: entry[0], status: 'active', expires_on: entry[1].expires_on}) : envelope(null, 401);
      }
      assert.equal(bearer, migrationToken, 'token management uses the migration token');
      if (rest === '/permission_groups') {
        return Response.json({success: true, result: cloud.groups ?? [
          {id: '8'.repeat(32), name: 'Secrets Store Read', scopes: ['com.cloudflare.api.account']},
          {id: storeGroupId, name: 'Secrets Store Write', scopes: ['com.cloudflare.api.account']},
          {id: '7'.repeat(32), name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account']},
        ], result_info: {total_pages: 1}});
      }
      if (rest === '' && init?.method === 'POST') {
        if (cloud.failMint) return envelope(null, 403);
        const body = JSON.parse(String(init.body));
        assert.ok(Date.parse(body.expires_on) - Date.now() <= 2 * 3600_000 + 5_000, 'expires within about 2 hours');
        assert.deepEqual(body.policies, [{effect: 'allow', resources: {['com.cloudflare.api.account.' + targetAccount]: '*'},
          permission_groups: [{id: storeGroupId}]}]);
        const id = randomBytes(16).toString('hex');
        const value = 'minted-' + randomBytes(12).toString('hex');
        const policies = cloud.widenToken ? [...body.policies, {effect: 'allow', resources: {['com.cloudflare.api.account.' + targetAccount]: '*'},
          permission_groups: [{id: '7'.repeat(32)}]}] : body.policies;
        cloud.tokens.set(id, {value, policies, expires_on: body.expires_on});
        cloud.minted.push(id);
        return envelope({id, value, status: 'active'});
      }
      const id = decodeURIComponent(rest.slice(1));
      if (init?.method === 'DELETE') {
        if (!cloud.tokens.delete(id)) return envelope(null, 404);
        cloud.revoked.push(id);
        return envelope({id});
      }
      const row = cloud.tokens.get(id);
      return row ? envelope({id, policies: row.policies, expires_on: row.expires_on, status: 'active'}) : envelope(null, 404);
    }
    if (url.pathname.endsWith('/workers/subdomain')) return envelope({subdomain: account === sourceAccount ? 'src' : 'dst'});
    if (url.pathname.endsWith(`/secrets_store/stores/${targetStore}/secrets`)) {
      return Response.json({success: true, result: [...cloud.target].map(([name, row]) => ({name, id: row.id, status: 'active'})),
        result_info: {total_pages: 1}});
    }
    const script = url.pathname.match(/\/workers\/scripts\/([^/]+)\/settings$/);
    if (script) return cloud.workers.has(decodeURIComponent(script[1])) ? envelope({}) : envelope(null, 404);
    return envelope(null, 404);
  }, async () => {}, account === sourceAccount);
}

const deps: RelayDeps = {
  wrangler(side, args) {
    cloud.wrangler.push([side, ...args]);
    if (args[0] === 'deploy') {
      if (cloud.failDeploy?.(side)) throw new Error('Wrangler deploy failed in the ' + side + ' account');
      const config = JSON.parse(readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
      cloud.workers.set(config.name, {side, name: config.name, config, secrets: {}});
    } else if (args[0] === 'secret' && args[1] === 'bulk') {
      cloud.bulkFiles.push(args[2]);
      const target = cloud.workers.get(args[args.indexOf('--name') + 1]);
      Object.assign(target!.secrets, JSON.parse(readFileSync(args[2], 'utf8')));
    } else if (args[0] === 'delete') {
      assert.ok(args.includes('--force'));
      cloud.workers.delete(args[1]);
    }
  },
  async post(url, body, bearer) {
    const {host, pathname} = new URL(url);
    const deployed = [...cloud.workers.values()].find(row => host.startsWith(row.name + '.'));
    if (!deployed) return {status: 404, json: null};
    const store = deployed.side === 'source' ? sourceValues : Object.fromEntries([...cloud.target].map(([name, row]) => [name, row.value]));
    const env: Record<string, unknown> = {...deployed.config.vars, ...deployed.secrets};
    for (const binding of deployed.config.secrets_store_secrets) {
      env[binding.binding] = {get: async () => {
        if (deployed.side === 'source' && cloud.failSourceRead?.(binding.secret_name)) throw new Error('read failure ' + marker);
        if (!(binding.secret_name in store)) throw new Error('secret not found');
        return store[binding.secret_name];
      }};
    }
    const response = await worker.fetch(new Request('https://' + host + pathname, {
      method: 'POST', headers: {authorization: 'Bearer ' + bearer}, body: JSON.stringify(body),
    }), env);
    const text = await response.text();
    assertNoValues(text, 'worker response');
    return {status: response.status, json: JSON.parse(text)};
  },
  log: line => void cloud.logs.push(line),
  mask: value => void cloud.masked.push(value),
  delay: async () => {},
};

function assertNoValues(text: string, where: string) {
  assert.ok(!text.includes(marker), `a secret value leaked into ${where}`);
  for (const value of allValues()) assert.ok(!text.includes(value), `a secret value leaked into ${where}`);
}

function assertNoText(text: string, value: string, where: string) {
  assert.ok(!text.includes(value), `a credential leaked into ${where}`);
}

function assertCleanRun() {
  assertNoValues(cloud.logs.join('\n'), 'logs');
  assertNoValues(JSON.stringify(cloud.wrangler), 'wrangler arguments');
  const commandLines = JSON.stringify(cloud.wrangler);
  for (const secret of [...Object.values(credentials), migrationToken, ...[...cloud.tokens.values()].map(token => token.value)]) {
    assert.ok(!commandLines.includes(secret), 'credential on a command line');
  }
  for (const token of cloud.tokens.values()) assertNoText(cloud.logs.join('\n'), token.value, 'logs');
  assert.equal(cloud.tokens.size, 0, 'the relay token was not revoked');
  assert.equal(existsSync(pendingPath(directory)), false, 'pending cleanup record left behind');
  if (existsSync(reportPath(directory))) {
    const report = readFileSync(reportPath(directory), 'utf8');
    assertNoValues(report, 'report');
    assert.doesNotMatch(report, /digest"|[0-9a-f]{64}/, 'report must not carry digests');
  }
  for (const file of cloud.bulkFiles) assert.equal(existsSync(file), false, 'secret bulk file was left on disk');
  assert.equal(cloud.workers.size, 0, 'relay Workers were left deployed');
}

function plan(): RelayPlan {
  return relayPlan([{inventory, dashboard}], map);
}

function run(extra: Partial<Parameters<typeof runRelay>[0]> = {}) {
  return runRelay({
    directory, plan: plan(), source: client(sourceAccount, 'fixture-deploy'), target: client(targetAccount, migrationToken),
    credentials, run: '123-1', deps, ...extra,
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cf-move-relay-test-'));
  cloud = {target: new Map(), workers: new Map(), writes: [], wrangler: [], bulkFiles: [], logs: [], tokens: new Map(), minted: [], revoked: [], masked: []};
  globalThis.fetch = secretsStoreApi as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(directory, {recursive: true, force: true});
});

test('relay plan binds every source store name, including unreferenced ones, with generated binding names', () => {
  const p = plan();
  assert.deepEqual(p.secrets.map(s => [s.binding, s.name, s.referenced]), [
    ['S000', 'AUTH_KEY', true], ['S001', 'ENCRYPTION_KEY', true], ['S002', 'UNBOUND_KEY', false], ['S003', 'WEBHOOK_KEY', true],
  ]);
  assert.equal(p.targetStore, targetStore);
  const unscoped: Dashboard = {...dashboard, results: {['store/' + sourceStore]: [{name: 'AUTH_KEY', scopes: ['ai_gateway']},
    {name: 'ENCRYPTION_KEY'}, {name: 'WEBHOOK_KEY'}]}};
  assert.throws(() => relayPlan([{inventory, dashboard: unscoped}], map), /lack the workers scope.*AUTH_KEY/);
  const partial: Dashboard = {...dashboard, results: {['store/' + sourceStore]: [{name: 'AUTH_KEY'}]}};
  assert.throws(() => relayPlan([{inventory, dashboard: partial}], map), /missing referenced names: ENCRYPTION_KEY, WEBHOOK_KEY/);
});

test('happy path creates every secret byte for byte, verifies digests, writes a digest-free report and deletes both Workers', async () => {
  const report = await run();
  assert.equal(report.allMatched, true);
  assert.equal(report.matched, 4);
  for (const [name, value] of Object.entries(sourceValues)) assert.equal(cloud.target.get(name)?.value, value);
  assert.deepEqual(report.names.map(row => row.relay), ['created', 'created', 'created', 'created']);
  assert.deepEqual(cloud.wrangler.filter(args => args[1] === 'delete').map(args => args[0]), ['target', 'source']);
  assert.equal(cloud.minted.length, 1);
  assert.deepEqual(cloud.revoked, cloud.minted, 'relay token revoked after the run');
  assert.equal(cloud.masked.length, 1, 'minted token masked before use');
  assert.equal(JSON.parse(readFileSync(reportPath(directory), 'utf8')).allMatched, true);
  assertCleanRun();
});

test('names that already exist in the target are updated in place', async () => {
  cloud.target.set('AUTH_KEY', {id: '1'.repeat(32), value: 'stale-fixture'});
  cloud.target.set('UNBOUND_KEY', {id: '2'.repeat(32), value: 'stale-fixture'});
  const report = await run();
  assert.equal(report.allMatched, true);
  assert.deepEqual(Object.fromEntries(report.names.map(row => [row.name, row.relay])),
    {AUTH_KEY: 'updated', ENCRYPTION_KEY: 'created', UNBOUND_KEY: 'updated', WEBHOOK_KEY: 'created'});
  assert.equal(cloud.target.get('AUTH_KEY')!.id, '1'.repeat(32));
  assert.equal(cloud.target.get('AUTH_KEY')!.value, sourceValues.AUTH_KEY);
  assert.deepEqual(cloud.writes.filter(write => write.method === 'PATCH').map(write => write.name).sort(), ['AUTH_KEY', 'UNBOUND_KEY']);
  assertCleanRun();
});

test('a partial failure fails the step with names only, and the next run resumes without rewriting verified names', async () => {
  cloud.failWrite = name => name === 'ENCRYPTION_KEY';
  await assert.rejects(run(), (error: Error) => {
    assert.match(error.message, /Missing in target: ENCRYPTION_KEY\./);
    assertNoValues(error.message, 'error');
    return true;
  });
  assert.equal(cloud.writes.filter(write => write.name === 'ENCRYPTION_KEY').length, 3, 'retried each round');
  const first = JSON.parse(readFileSync(reportPath(directory), 'utf8'));
  assert.deepEqual(first.names.filter((row: {matched: boolean}) => !row.matched).map((row: {name: string}) => row.name), ['ENCRYPTION_KEY']);
  assertCleanRun();

  cloud.failWrite = undefined;
  cloud.writes = [];
  const report = await run({run: '123-2'});
  assert.equal(report.allMatched, true);
  assert.deepEqual(cloud.writes.map(write => write.name), ['ENCRYPTION_KEY']);
  assert.deepEqual(report.names.map(row => row.relay), ['skipped-verified', 'created', 'skipped-verified', 'skipped-verified']);
  assertCleanRun();
});

test('an unreadable source value is reported by name and never written', async () => {
  cloud.failSourceRead = name => name === 'WEBHOOK_KEY';
  await assert.rejects(run(), /Missing in target: WEBHOOK_KEY\./);
  assert.equal(cloud.writes.some(write => write.name === 'WEBHOOK_KEY'), false);
  assertCleanRun();
});

test('a digest mismatch fails the step and names the secret', async () => {
  cloud.corrupt = name => name === 'AUTH_KEY';
  await assert.rejects(run(), (error: Error) => {
    assert.match(error.message, /Digest mismatch or unreadable: AUTH_KEY\./);
    assert.doesNotMatch(error.message, /ENCRYPTION_KEY|WEBHOOK_KEY|UNBOUND_KEY/);
    return true;
  });
  const report = JSON.parse(readFileSync(reportPath(directory), 'utf8'));
  assert.equal(report.allMatched, false);
  assert.deepEqual(report.names.find((row: {name: string}) => row.name === 'AUTH_KEY'), {
    name: 'AUTH_KEY', referenced: true, relay: 'created', present: true, matched: false,
  });
  assertCleanRun();
});

test('both Workers are deleted and temp secret files removed when a later step fails', async () => {
  cloud.failDeploy = side => side === 'target';
  await assert.rejects(run(), /deploy failed in the target account/);
  assert.deepEqual(cloud.wrangler.filter(args => args[1] === 'delete').map(args => args[0]), ['target', 'source']);
  assert.equal(existsSync(reportPath(directory)), false);
  assertCleanRun();
});

test('cleanup failure of a Worker that still exists fails the step', async () => {
  const failing: RelayDeps = {...deps, wrangler(side, args) {
    if (args[0] === 'delete' && side === 'source') throw new Error('Wrangler delete failed');
    deps.wrangler(side, args);
  }};
  await assert.rejects(run({deps: failing}), /cleanup failed for Worker cf-move-relay-src-123-1 \(source\)/);
  assert.match(cloud.logs.join('\n'), /Remove them in the dashboard now/);
  assert.deepEqual(cloud.revoked, cloud.minted, 'the token is revoked even when a Worker delete fails');
  assert.deepEqual(JSON.parse(readFileSync(pendingPath(directory), 'utf8')).workers, [{side: 'source', script: 'cf-move-relay-src-123-1'}]);
  await assert.rejects(run({run: '124-1'}), /left resources behind/);
  // The workflow's always() step (secrets-relay --cleanup) finishes the job.
  await cleanupRelay(directory, {source: client(sourceAccount, 'fixture-deploy'), target: client(targetAccount, migrationToken)}, deps);
  assertCleanRun();
});

test('relay Worker fails closed without the bearer and refuses relays in the target deployment', async () => {
  const call = (path: string, env: Record<string, unknown>, auth = 'Bearer ' + credentials.relayAuth) => worker.fetch(
    new Request('https://relay.example' + path, {method: 'POST', headers: {authorization: auth}, body: '{"names":["AUTH_KEY"]}'}), env);
  const vars = {RELAY_SECRETS: JSON.stringify([{name: 'AUTH_KEY', binding: 'S000'}]), S000: {get: async () => sourceValues.AUTH_KEY}};
  assert.equal((await call('/digests', {...vars, DIGEST_KEY: credentials.digestKey})).status, 401, 'no RELAY_AUTH configured');
  assert.equal((await call('/digests', {...vars, DIGEST_KEY: credentials.digestKey, RELAY_AUTH: credentials.relayAuth}, 'Bearer wrong')).status, 401);
  const configured = {...vars, DIGEST_KEY: credentials.digestKey, RELAY_AUTH: credentials.relayAuth};
  assert.equal((await call('/relay', configured)).status, 503, 'target deployment has no TARGET_* secrets');
  const ok = await call('/digests', configured);
  const text = await ok.text();
  assertNoValues(text, 'digest response');
  assert.match(JSON.parse(text).results[0].digest, /^[0-9a-f]{64}$/);
  assert.equal((await worker.fetch(new Request('https://relay.example/relay'), configured)).status, 404);
  const batch = (count: number) => worker.fetch(new Request('https://relay.example/digests', {method: 'POST',
    headers: {authorization: 'Bearer ' + credentials.relayAuth}, body: JSON.stringify({names: Array(count).fill('AUTH_KEY')})}), configured);
  assert.equal((await batch(maxBatch)).status, 200);
  assert.equal((await batch(maxBatch + 1)).status, 400, 'the Worker and the CLI agree on the batch size');
  const source = readFileSync(new URL('./relay-worker.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^export (?!default)/m, 'a Workers module exports only its handler');
  assert.doesNotMatch(source, /console\./);
  for (const file of ['./relay-worker.mjs', './proxy-worker.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /redirect:\s*'error'/, file + ': the Workers runtime rejects redirect: error');
  }
});

test('a 90-name catalog is split under the Workers text binding limit and read back whole by the Worker', async () => {
  const secrets = Array.from({length: 90}, (_, index) => ({name: 'Secret-' + index + '-' + 'x'.repeat(40), binding: 'S' + String(index).padStart(3, '0'),
    referenced: false, scopes: ['workers'], comment: 'c'.repeat(80)}));
  const config = workerConfig('relay', sourceAccount, sourceStore, secrets);
  const vars = config.vars as Record<string, string>;
  assert.ok(Object.keys(vars).length > 1);
  for (const value of Object.values(vars)) assert.ok(Buffer.byteLength(value) <= catalogVarBytes);
  assert.equal(config.secrets_store_secrets.length, 90);
  const env: Record<string, unknown> = {...vars, DIGEST_KEY: credentials.digestKey, RELAY_AUTH: credentials.relayAuth};
  for (const secret of secrets) env[secret.binding] = {get: async () => 'value-' + secret.binding};
  const last = secrets.at(-1)!.name;
  const response = await worker.fetch(new Request('https://relay.example/digests', {method: 'POST',
    headers: {authorization: 'Bearer ' + credentials.relayAuth}, body: JSON.stringify({names: [secrets[0].name, last]})}), env);
  const results = (await response.json() as {results: {status: string}[]}).results;
  assert.deepEqual(results.map(row => row.status), ['ok', 'ok']);
});

test('cutover preflight requires a matching report with every store name verified', async () => {
  assert.throws(() => assertRelayVerified(directory, plan(), targetAccount), /Run secrets-relay first/);
  await run();
  assertRelayVerified(directory, plan(), targetAccount);
  assert.throws(() => assertRelayVerified(directory, plan(), 'f'.repeat(32)), /another account pair/);
  const report = JSON.parse(readFileSync(reportPath(directory), 'utf8'));
  report.names[1].matched = false;
  writeFileSync(reportPath(directory), JSON.stringify(report));
  assert.throws(() => assertRelayVerified(directory, plan(), targetAccount), /not verified for: ENCRYPTION_KEY/);
  const extra = relayPlan([{inventory, dashboard: {...dashboard, results: {['store/' + sourceStore]: [
    ...(dashboard.results['store/' + sourceStore] as object[]), {name: 'NEW_KEY'}]}}}], map);
  report.names[1].matched = true;
  writeFileSync(reportPath(directory), JSON.stringify(report));
  assert.throws(() => assertRelayVerified(directory, extra, targetAccount), /not verified for: NEW_KEY/);
});

test('secrets-relay dry run prints the binding list and plan without network or writes', async () => {
  const repos = mkdtempSync(join(tmpdir(), 'cf-move-relay-dry-'));
  try {
    for (const repo of ['AlUmmahNow', 'AlUmmahNowAuth', 'AlUmmahNowCMS', 'AlUmmahNowUI']) {
      const dir = join(repos, repo);
      mkdirSync(dir);
      execFileSync('git', ['init', '-q'], {cwd: dir});
      const config = repo === 'AlUmmahNow'
        ? {name: 'worker-qa', secrets_store_secrets: [{binding: 'AUTH', store_id: sourceStore, secret_name: 'AUTH_KEY'}]}
        : {name: repo.toLowerCase() + '-qa'};
      writeFileSync(join(dir, 'wrangler.qa.jsonc'), JSON.stringify(config));
      execFileSync('git', ['add', 'wrangler.qa.jsonc'], {cwd: dir});
    }
    const offline = join(repos, 'offline.mjs');
    writeFileSync(offline, 'globalThis.fetch = async () => { throw new Error("network forbidden"); };');
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
    const call = (state: string) => promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings',
      '--import', pathToFileURL(offline).href, cli, 'secrets-relay', '--env', 'qa', '--dry-run',
      '--repos-dir', repos, '--state-dir', state]);

    const configOnly = JSON.parse((await call(join(repos, 'empty-state'))).stdout);
    assert.deepEqual(configOnly.bindings, [{binding: 'S000', name: 'AUTH_KEY', referenced: true}]);
    assert.match(configOnly.names, /tracked configs only/);

    const state = join(repos, 'state');
    mkdirSync(join(state, 'qa'), {recursive: true});
    writeFileSync(join(state, 'qa', 'dashboard.private.json'), JSON.stringify({inventory, dashboard}));
    writeFileSync(join(state, 'qa', 'id-map.json'), JSON.stringify(map));
    const full = JSON.parse((await call(state)).stdout);
    assert.equal(full.total, 4);
    assert.equal(full.referenced, 3);
    assert.equal(full.targetStore, targetStore);
    assert.deepEqual(full.bindings.map((row: {name: string}) => row.name), Object.keys(sourceValues));
    assert.equal(existsSync(reportPath(state)), false, 'dry run writes no report');
  } finally {
    rmSync(repos, {recursive: true, force: true});
  }
});

test('minting failure fails the step without any fallback token and deploys nothing', async () => {
  cloud.failMint = true;
  await assert.rejects(run(), /needs Account API Tokens Edit/);
  assert.deepEqual(cloud.wrangler, [], 'nothing deployed without a minted token');
  assert.equal(cloud.writes.length, 0);
  assertCleanRun();
});

test('the relay Worker receives only the minted token and it is revoked when the run fails', async () => {
  cloud.failDeploy = side => side === 'target';
  let relayToken: string | undefined;
  const watching: RelayDeps = {...deps, wrangler(side, args) {
    deps.wrangler(side, args);
    if (args[0] === 'secret' && side === 'source') relayToken = cloud.workers.get('cf-move-relay-src-123-1')!.secrets.TARGET_API_TOKEN;
  }};
  await assert.rejects(run({deps: watching}), /deploy failed in the target account/);
  assert.ok(relayToken?.startsWith('minted-'));
  assert.notEqual(relayToken, migrationToken);
  assert.deepEqual(cloud.revoked, cloud.minted);
  assert.deepEqual(cloud.masked, [relayToken]);
  assertCleanRun();
});

test('a missing Secrets Store permission group or a broader minted token fails before anything is deployed', async () => {
  cloud.groups = [{id: '7'.repeat(32), name: 'Workers Scripts Write', scopes: ['com.cloudflare.api.account']}];
  await assert.rejects(run(), /found 0/);
  assert.equal(cloud.minted.length, 0);
  assert.deepEqual(cloud.wrangler, []);
  assertCleanRun();

  cloud.groups = undefined;
  cloud.widenToken = true;
  await assert.rejects(run(), /scope check failed/);
  assert.equal(cloud.minted.length, 1);
  assert.deepEqual(cloud.revoked, cloud.minted, 'a wrongly scoped token is revoked at once');
  assert.deepEqual(cloud.wrangler, []);
  assertCleanRun();
});
