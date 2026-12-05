import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { classifyIssues, type Dashboard, type Item } from './discovery.ts';
import { generatedHosts, isGenerated, portableReferences } from './dns.ts';
import { pageRuleCandidates } from './review.ts';
import { applyConfig, plannedChanges } from './rewrite.ts';
import { S3, S3Error, deriveS3 } from './s3.ts';
import { assertDeployIsSource, deployAccount, pullState, pushState, readState, resolveSource, stateBucket } from './state.ts';
import { droppedFromInventory, keepZoneBound, privateSnapshot, splitSensitive } from './snapshot.ts';
import { pick, type IdMap } from './provision.ts';
import { clearKvCheckpoints, copyKv, kvKeyHash } from './copy.ts';

const source = 'a'.repeat(32);
const target = 'b'.repeat(32);
const temp = (name: string) => mkdtempSync(join(tmpdir(), 'cf-move-' + name + '-'));

/** In-memory R2 S3 endpoint honouring If-None-Match: * and If-Match. */
function memoryR2() {
  const objects = new Map<string, {body: Buffer; etag: string}>();
  let version = 0;
  const request = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=tok-id\//);
    const [, bucket, ...rest] = url.pathname.split('/');
    assert.equal(decodeURIComponent(bucket), stateBucket);
    const key = rest.map(decodeURIComponent).join('/');
    const method = init.method ?? 'GET';
    if (method === 'GET' && !key) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const rows = [...objects].filter(([name]) => name.startsWith(prefix))
        .map(([name, row]) => `<Contents><Key>${name.replaceAll('&', '&amp;')}</Key><Size>${row.body.length}</Size><LastModified>2026-11-29T00:00:00Z</LastModified><ETag>"${row.etag}"</ETag></Contents>`);
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${rows.join('')}</ListBucketResult>`);
    }
    const existing = objects.get(key);
    if (method === 'GET') return existing ? new Response(existing.body, {headers: {etag: `"${existing.etag}"`}}) : new Response('<Error><Code>NoSuchKey</Code></Error>', {status: 404});
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, {status: 204});
    }
    if (method === 'PUT') {
      if (headers.get('if-none-match') === '*' && existing) return new Response('', {status: 412});
      const match = headers.get('if-match');
      if (match && existing?.etag !== match) return new Response('', {status: 412});
      const etag = 'e' + ++version;
      objects.set(key, {body: Buffer.from(init.body as string | Uint8Array), etag});
      return new Response('', {headers: {etag: `"${etag}"`}});
    }
    return new Response('', {status: 400});
  }) as typeof fetch;
  return {objects, client: new S3('https://' + target + '.r2.cloudflarestorage.com', {accessKeyId: 'tok-id', secretAccessKey: 's'}, request, async () => {})};
}

test('derived R2 keys are the token id and the SHA-256 of the value', () => {
  const keys = deriveS3({id: 'abc', value: 'secret-value'});
  assert.equal(keys.accessKeyId, 'abc');
  assert.equal(keys.secretAccessKey, createHash('sha256').update('secret-value').digest('hex'));
});

test('state pulls under a lock, pushes changes and deletions, and refuses a second holder', async () => {
  const r2 = memoryR2();
  const base = temp('state');
  try {
    const first = join(base, 'one');
    const meta = join(base, 'meta.json');
    assert.equal(await pullState(r2.client, first, meta, {run: '1-1', step: 'inventory', env: 'qa'}), 0);
    mkdirSync(join(first, 'qa'), {recursive: true});
    writeFileSync(join(first, 'qa', 'id-map.json'), '{"a":1}');
    writeFileSync(join(first, 'pending.json'), '{}');
    await assert.rejects(pullState(r2.client, join(base, 'other'), join(base, 'm2.json'), {run: '2-1', step: 'provision', env: 'qa'}),
      /locked by run 1-1/);
    assert.deepEqual(await pushState(r2.client, first, meta), {changed: 2, removed: 0});
    assert.equal(r2.objects.has('lock.json'), false, 'push releases the lock');

    const second = join(base, 'two');
    assert.equal(await pullState(r2.client, second, meta, {run: '3-1', step: 'provision', env: 'qa'}), 2);
    assert.equal(readFileSync(join(second, 'qa', 'id-map.json'), 'utf8'), '{"a":1}');
    rmSync(join(second, 'pending.json'));
    assert.deepEqual(await pushState(r2.client, second, meta), {changed: 0, removed: 1});
    assert.deepEqual([...r2.objects.keys()].sort(), ['state/qa/id-map.json']);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('a side job reads the state while another run holds the lock, and leaves the lock alone', async () => {
  const r2 = memoryR2();
  const base = temp('side');
  try {
    const first = join(base, 'one');
    const meta = join(base, 'meta.json');
    await pullState(r2.client, first, meta, {run: '1-1', step: 'provision', env: 'prod'});
    mkdirSync(join(first, 'prod'), {recursive: true});
    writeFileSync(join(first, 'prod', 'id-map.json'), '{"a":1}');
    await pushState(r2.client, first, meta);
    await pullState(r2.client, join(base, 'copy'), meta, {run: '2-1', step: 'data-copy', env: 'prod'});
    const lock = r2.objects.get('lock.json');
    const side = join(base, 'side');
    assert.equal(await readState(r2.client, side), 1);
    assert.equal(readFileSync(join(side, 'prod', 'id-map.json'), 'utf8'), '{"a":1}');
    assert.equal(r2.objects.get('lock.json'), lock, 'the running step keeps its lock');
    assert.deepEqual([...r2.objects.keys()].sort(), ['lock.json', 'state/prod/id-map.json']);
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

test('an expired lock is taken over; a live one is not', async () => {
  const r2 = memoryR2();
  const base = temp('lock');
  try {
    const meta = join(base, 'meta.json');
    let now = Date.parse('2026-11-29T00:00:00Z');
    await pullState(r2.client, join(base, 'a'), meta, {run: 'old', step: 'data-copy', env: 'qa'}, () => now);
    now += 8 * 60 * 60 * 1000;
    await pullState(r2.client, join(base, 'b'), join(base, 'meta2.json'), {run: 'new', step: 'data-copy', env: 'qa'}, () => now);
    assert.equal(JSON.parse(r2.objects.get('lock.json')!.body.toString()).run, 'new');
  } finally {
    rmSync(base, {recursive: true, force: true});
  }
});

function verifyingFetch(tokenId: string) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/user/tokens/verify')) return Response.json({success: true, result: {id: tokenId, status: 'active'}});
    return Response.json({success: false, errors: [{code: 1000}]}, {status: 401});
  }) as typeof fetch;
}

test('the first state write records the source from CI credentials; after the flip the recorded account needs an override', async () => {
  const dir = temp('source');
  try {
    const make = (account: string, token: string) => new Cloudflare(account, token, verifyingFetch('tok-1'), async () => {});
    const first = await resolveSource(dir, target, {CLOUDFLARE_ACCOUNT_ID: source, CLOUDFLARE_API_TOKEN: 'ci'}, make);
    assert.equal(first.account, source);
    assert.equal(JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')).tokenId, 'tok-1');
    assertDeployIsSource(dir, source);
    // After the CI switch CLOUDFLARE_* point at the target.
    await assert.rejects(resolveSource(dir, target, {CLOUDFLARE_ACCOUNT_ID: target, CLOUDFLARE_API_TOKEN: 'new'}, make), /CF_MOVE_SOURCE_API_TOKEN/);
    assert.throws(() => assertDeployIsSource(dir, target), /recorded source account/);
    const later = await resolveSource(dir, target, {CLOUDFLARE_ACCOUNT_ID: target, CF_MOVE_SOURCE_API_TOKEN: 'minted'}, make);
    assert.equal(later.token, 'minted');
    await assert.rejects(resolveSource(temp('same'), target, {CLOUDFLARE_ACCOUNT_ID: target, CLOUDFLARE_API_TOKEN: 'x'}, make), /same/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('after the CI switch a CI token covering both accounts serves the source named by CF_MOVE_SOURCE_ACCOUNT_ID', async () => {
  const dir = temp('source-pair');
  try {
    const reads: string[] = [];
    const reaching = (allowed: boolean) => (account: string, token: string) => new Cloudflare(account, token, (async (input: string | URL | Request) => {
      const url = String(input);
      reads.push(new URL(url).pathname);
      if (url.endsWith('/tokens/verify')) return Response.json({success: true, result: {id: 'tok-1', status: 'active'}});
      if (url.includes('/workers/scripts') && url.includes(source)) {
        return allowed ? Response.json({success: true, result: []}) : Response.json({success: false, errors: [{code: 10000}]}, {status: 403});
      }
      return Response.json({success: false, errors: [{code: 1000}]}, {status: 401});
    }) as typeof fetch, async () => {});
    await resolveSource(dir, target, {CLOUDFLARE_ACCOUNT_ID: source, CLOUDFLARE_API_TOKEN: 'old'}, reaching(true));
    const flipped = {CLOUDFLARE_ACCOUNT_ID: target, CLOUDFLARE_API_TOKEN: 'both', CF_MOVE_SOURCE_ACCOUNT_ID: source};
    const both = await resolveSource(dir, target, flipped, reaching(true));
    assert.equal(both.token, 'both');
    assert.equal(both.account, source);
    assert.ok(reads.some(path => path === `/client/v4/accounts/${source}/workers/scripts`));
    // A CI token that verifies but was never given the source account fails here, naming what is missing.
    await assert.rejects(resolveSource(dir, target, flipped, reaching(false)), /cannot read the source account .*account resources/);
    // An explicit source token still wins, and is not probed.
    reads.length = 0;
    const override = await resolveSource(dir, target, {...flipped, CF_MOVE_SOURCE_API_TOKEN: 'minted'}, reaching(false));
    assert.equal(override.token, 'minted');
    assert.ok(!reads.some(path => path.includes('/workers/scripts')));
    // The relay's deploy account follows the same pair.
    assert.equal(deployAccount(flipped), source);
    assertDeployIsSource(dir, deployAccount(flipped));
    assert.throws(() => assertDeployIsSource(dir, deployAccount({CLOUDFLARE_ACCOUNT_ID: target})), /CF_MOVE_SOURCE_ACCOUNT_ID/);
    await assert.rejects(resolveSource(dir, target, {...flipped, CF_MOVE_SOURCE_ACCOUNT_ID: target}, reaching(true)), /differs/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

function dashboard(): Dashboard {
  return {
    sourceAccount: source, collectedAt: '', results: {
      zones: [{id: '1'.repeat(32), name: 'alummahnow.net'}, {id: '2'.repeat(32), name: 'alummahnow.org'}],
      'alummahnow.net/emailRouting': {enabled: false},
      'alummahnow.net/dns': [
        {id: 'r1', type: 'MX', name: 'alummahnow.net', content: 'mail.protonmail.ch', proxied: false, priority: 10},
        {id: 'r2', type: 'AAAA', name: 'videos.api.alummahnow.net', content: '100::', proxied: true},
        {id: 'r3', type: 'AAAA', name: 'old.alummahnow.net', content: '100::', proxied: true},
        {id: 'r4', type: 'AAAA', name: 'go.alummahnow.net', content: '100::', proxied: true},
      ],
      'alummahnow.org/emailRouting': {enabled: true},
      'alummahnow.org/dns': [],
      'alummahnow.net/rulesets': [{id: 'c'.repeat(32), kind: 'zone', phase: 'http_request_dynamic_redirect'}, {id: 'd'.repeat(32), kind: 'root', phase: 'ddos_l7'}],
      'alummahnow.org/rulesets': [{id: 'd'.repeat(32), kind: 'root', phase: 'ddos_l7'}],
      ['alummahnow.net/ruleset/' + 'c'.repeat(32)]: {rules: [{action: 'redirect', expression: '(http.host eq "go.alummahnow.net")', description: 'go'}]},
      'alummahnow.net/workersRoutes': [{pattern: 'videos.api.alummahnow.net/*', script: 'videos'}],
      workerDomains: [],
    },
    issues: [
      {label: 'alummahnow.net/emailRules', error: '403'},
      {label: 'alummahnow.org/emailRules', error: '403'},
      {label: 'alummahnow.net/ruleset/' + 'd'.repeat(32), error: '403'},
      {label: 'access', error: '403'},
      {label: 'alummahnow.net/pageRules', error: '403'},
      {label: 'queue/jobs', error: 'Queue missing from source account listing'},
    ],
  };
}

test('discovery issues: email routing off and managed rulesets resolve; Access and page rules stay open but non-blocking', () => {
  const result = classifyIssues(dashboard());
  assert.deepEqual(result.resolved.map(issue => issue.label), ['alummahnow.net/emailRules', 'alummahnow.net/ruleset/' + 'd'.repeat(32)]);
  assert.deepEqual(result.open.map(issue => issue.label), ['alummahnow.org/emailRules', 'access', 'alummahnow.net/pageRules', 'queue/jobs']);
  assert.deepEqual(result.blocking.map(issue => issue.label), ['queue/jobs']);
  const reviewed = classifyIssues(dashboard(), {access: 'Access not used', 'alummahnow.net/pageRules': 'none in effect'});
  assert.deepEqual(reviewed.open.map(issue => issue.label), ['alummahnow.org/emailRules', 'queue/jobs']);
});

test('page rule inference flags proxied hostnames with no Worker or readable host rule', () => {
  const entry = {inventory: {env: 'prod'} as never, dashboard: dashboard()};
  assert.deepEqual(pageRuleCandidates([entry]).map(row => row.name), ['old.alummahnow.net']);
});

test('rules may reference managed rulesets but not lists or custom rulesets', () => {
  const managed = new Set(['d'.repeat(32)]);
  assert.equal(portableReferences({action: 'execute', action_parameters: {id: 'd'.repeat(32)}}, managed), true);
  assert.equal(portableReferences({action: 'skip', action_parameters: {ruleset: 'current'}}, managed), true);
  assert.equal(portableReferences({action: 'execute', action_parameters: {id: 'e'.repeat(32)}}, managed), false);
  assert.equal(portableReferences({action: 'block', expression: 'ip.src in $list'}, managed), true);
  assert.equal(portableReferences({action: 'skip', action_parameters: {list_id: 'x'}}, managed), false);
});

test('the private snapshot seals personal data the steps never read', () => {
  const data = dashboard();
  data.results.access = [{id: 'app', name: 'Admin', policies: [{include: [{email: {email: 'owner@example.com'}}]}]}];
  const {dashboard: readable, sealed} = splitSensitive(data);
  assert.equal(JSON.stringify(readable).includes('owner@example.com'), false);
  assert.ok(JSON.stringify(sealed).includes('owner@example.com'));
});

test('a snapshot taken after the zones left the source keeps what the zones took with them', () => {
  const zoneNames = ['alummahnow.net', 'alummahnow.org'];
  const earlier: Dashboard = {sourceAccount: source, collectedAt: '2026-11-29T00:00:00.000Z', issues: [
    {label: 'alummahnow.net/pageRules', error: 'reviewed'}, {label: 'queue/old', error: 'gone since'},
  ], results: {
    zones: zoneNames.map(name => ({name, id: name})),
    'alummahnow.net/dns': [{id: 'r1', type: 'MX', name: 'alummahnow.net'}],
    'alummahnow.net/emailRules': [{id: 'e1', enabled: true, priority: 0, sealed: true}],
    access: [{id: 'app', sealed: true}],
    workerDomains: [{hostname: 'alummahnow.net', service: 'web'}],
    'r2/media/domains/custom': {domains: [{domain: 'media.alummahnow.net'}]},
    'r2/media/cors': {rules: ['old']},
    'schedules/processor': {schedules: [{cron: '17 * * * *'}]},
    unmatchedWorkers: ['al-ummah-now-mcp'],
    queues: [{queue_name: 'errors', settings: {delivery_paused: false}}],
  }};
  const fresh: Dashboard = {sourceAccount: source, collectedAt: '2026-12-05T16:00:00.000Z', issues: [
    {label: 'alummahnow.net', error: 'Zone missing from source account listing'}, {label: 'queueConsumers/video-pull', error: 'new'},
  ], results: {
    zones: [], access: [{id: 'app', name: 'Admin', policies: [{include: [{email: {email: 'owner@example.com'}}]}]}], workerDomains: [],
    'r2/media/domains/custom': {domains: []}, 'r2/media/cors': {rules: ['new']},
    'r2/lake/domains/custom': {domains: []}, 'r2/lake/cors': null,
    // The freeze cleared the crons and paused the queues at the source.
    'schedules/processor': {schedules: []}, 'schedules/mcp': {schedules: []},
    unmatchedWorkers: [],
    queues: [{queue_name: 'errors', settings: {delivery_paused: true}}, {queue_name: 'video-pull'}],
  }};
  const merged = keepZoneBound(earlier, fresh, zoneNames)!;
  assert.deepEqual(merged.results.zones, earlier.results.zones);
  assert.deepEqual(merged.results['alummahnow.net/dns'], earlier.results['alummahnow.net/dns']);
  assert.deepEqual(merged.results.workerDomains, earlier.results.workerDomains);
  assert.deepEqual(merged.results['r2/media/domains/custom'], earlier.results['r2/media/domains/custom']);
  assert.deepEqual(merged.results.access, earlier.results.access);
  // What the earlier snapshot recorded stays, the settings the freeze changed at the source included.
  assert.deepEqual(merged.results['r2/media/cors'], {rules: ['old']});
  assert.deepEqual(merged.results['schedules/processor'], {schedules: [{cron: '17 * * * *'}]});
  // Only what the earlier snapshot lacks is added.
  assert.deepEqual(merged.results['schedules/mcp'], {schedules: []});
  assert.deepEqual(merged.results['r2/lake/domains/custom'], {domains: []});
  assert.equal('r2/lake/cors' in merged.results, true);
  assert.deepEqual(merged.results.queues, [{queue_name: 'errors', settings: {delivery_paused: false}}, {queue_name: 'video-pull'}]);
  assert.deepEqual(merged.results.unmatchedWorkers, []);
  assert.deepEqual(merged.issues.map(issue => issue.label), ['alummahnow.net/pageRules', 'queue/old', 'queueConsumers/video-pull']);
  assert.equal(merged.collectedAt, fresh.collectedAt);

  // The sealed file of the earlier snapshot is not replaced by the counts a merged snapshot carries.
  const directory = temp('merged');
  try {
    writeFileSync(join(directory, 'dashboard.sealed.json'), 'earlier');
    privateSnapshot(directory, {env: 'prod', resources: [], workers: [], zones: zoneNames} as never, merged, new Set(), true);
    assert.equal(readFileSync(join(directory, 'dashboard.sealed.json'), 'utf8'), 'earlier');
    const written = JSON.parse(readFileSync(join(directory, 'dashboard.private.json'), 'utf8')) as {dashboard: Dashboard};
    assert.deepEqual(written.dashboard.results.access, earlier.results.access);
    assert.equal(JSON.stringify(written).includes('owner@example.com'), false);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }

  // A refresh only ever adds to the inventory.
  const had = {resources: [{kind: 'queue', name: 'errors'}, {kind: 'r2', name: 'media'}], workers: [{name: 'web'}, {name: 'sites'}]};
  const has = {resources: [{kind: 'queue', name: 'errors'}, {kind: 'queue', name: 'video-pull'}], workers: [{name: 'web'}, {name: 'mcp'}]};
  assert.deepEqual(droppedFromInventory(had as never, has as never), ['r2 media', 'config of sites']);
  assert.deepEqual(droppedFromInventory(had as never, {resources: [...had.resources, ...has.resources], workers: [...had.workers, ...has.workers]} as never), []);

  // While the source still holds every zone, the new snapshot stands on its own, unless the environment is frozen:
  // a moved zone stays listed for a while, and the frozen source shows cleared crons and paused queues.
  const listedStill = {...fresh, results: {...fresh.results, zones: earlier.results.zones}};
  assert.equal(keepZoneBound(earlier, listedStill, zoneNames), undefined);
  assert.deepEqual(keepZoneBound(earlier, listedStill, zoneNames, true)!.results['schedules/processor'], {schedules: [{cron: '17 * * * *'}]});
  assert.throws(() => keepZoneBound(earlier, {...fresh, results: {...fresh.results, zones: [{name: 'alummahnow.org'}]}}, zoneNames), /some of the zones/);
  assert.throws(() => keepZoneBound({...earlier, sourceAccount: target}, fresh, zoneNames), /another source account/);
});

test('config rewrite replaces every known source ID in tracked files and keeps formatting', () => {
  const root = temp('rewrite');
  try {
    for (const repo of ['AlUmmahNow', 'AlUmmahNowAuth', 'AlUmmahNowCMS', 'AlUmmahNowUI']) {
      const dir = join(root, repo);
      mkdirSync(join(dir, 'scripts', 'cf-move'), {recursive: true});
      execFileSync('git', ['init', '-q'], {cwd: dir});
      writeFileSync(join(dir, 'wrangler.jsonc'), `{\n  // keep me\n  "account_id": "${source}",\n  "d1_databases": [{"database_id": "11111111-2222-3333-4444-555555555555"}]\n}\n`);
      writeFileSync(join(dir, 'zone.ts'), `export const zone = '${'9'.repeat(32)}';\n`);
      writeFileSync(join(dir, 'scripts', 'cf-move', 'map.json'), `"${source}"`);
      execFileSync('git', ['add', '.'], {cwd: dir});
    }
    const map = (env: IdMap['env']): IdMap => ({version: 1, env, sourceAccount: source, targetAccount: target,
      ids: env === 'qa' ? {'11111111-2222-3333-4444-555555555555': '66666666-7777-8888-9999-000000000000'} : {}, queues: {}, widgets: {}});
    const plan = plannedChanges(root, [map('qa'), map('stage'), map('prod')], {['9'.repeat(32)]: '8'.repeat(32)});
    const app = plan.find(row => row.repo === 'AlUmmahNow')!;
    assert.deepEqual(app.files.map(file => file.file).sort(), ['wrangler.jsonc', 'zone.ts']);
    assert.match(app.files.find(file => file.file === 'wrangler.jsonc')!.text, /\/\/ keep me\n {2}"account_id": "b{32}"/);
    assert.ok(app.files.find(file => file.file === 'wrangler.jsonc')!.text.includes('66666666-7777-8888-9999-000000000000'));
    assert.deepEqual(plan.flatMap(row => row.leftovers), []);
    assert.equal(existsSync(join(root, 'AlUmmahNow', 'scripts', 'cf-move', 'map.json')), true);
    // The first deploy rewrites one checkout in place: no branch, no commit, the other repositories untouched.
    const zoneIds = {['9'.repeat(32)]: '8'.repeat(32)};
    assert.deepEqual(applyConfig(root, 'AlUmmahNowCMS', [map('qa'), map('stage'), map('prod')], zoneIds).sort(),
      ['scripts/cf-move/map.json', 'wrangler.jsonc', 'zone.ts']);
    assert.match(readFileSync(join(root, 'AlUmmahNowCMS', 'wrangler.jsonc'), 'utf8'), /"account_id": "b{32}"/);
    assert.ok(readFileSync(join(root, 'AlUmmahNowUI', 'wrangler.jsonc'), 'utf8').includes(source));
    assert.equal(readFileSync(join(root, 'AlUmmahNow', 'scripts', 'cf-move', 'map.json'), 'utf8'), `"${source}"`);
    assert.deepEqual(applyConfig(root, 'AlUmmahNowCMS', [map('qa'), map('stage'), map('prod')], zoneIds), []);
    assert.throws(() => applyConfig(root, 'SomethingElse', [map('qa'), map('stage'), map('prod')], zoneIds), /Unknown repository/);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

test('the proxy Worker forwards only allowlisted internal calls and adds the key itself', async () => {
  const worker = (await import('./proxy-worker.mjs')).default as {fetch(request: Request, env: Record<string, unknown>): Promise<Response>};
  const bearer = 'f'.repeat(64);
  const seen: {url: string; key: string | null}[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    seen.push({url: String(input), key: new Headers(init.headers).get('x-api-key')});
    return Response.json({pending: 0});
  }) as typeof fetch;
  try {
    // The same rules without their service bindings: the call goes out through fetch.
    const {proxyAllow} = await import('./proxy.ts');
    const env = {RELAY_AUTH: bearer, INTERNAL_KEY: {get: async () => 'internal-key'},
      PROXY_ALLOW: JSON.stringify(proxyAllow('qa').map(rule => ({host: rule.host, path: rule.path, methods: rule.methods})))};
    const call = (body: unknown, auth = bearer) => worker.fetch(new Request('https://proxy.example/forward', {
      method: 'POST', headers: {authorization: 'Bearer ' + auth}, body: JSON.stringify(body)}), env);
    assert.equal((await call({url: 'https://realtime.qa.alummahnow.net/internal/counter-drain/' + 'a'.repeat(64)}, 'wrong')).status, 401);
    assert.equal((await call({url: 'https://evil.example/internal/counter-drain/' + 'a'.repeat(64)})).status, 403);
    assert.equal((await call({url: 'https://realtime.qa.alummahnow.net/internal/other'})).status, 403);
    const ok = await call({url: 'https://realtime.qa.alummahnow.net/internal/counter-drain/' + 'a'.repeat(64), method: 'GET'});
    assert.deepEqual(await ok.json(), {status: 200, body: {pending: 0}});
    assert.deepEqual(seen, [{url: 'https://realtime.qa.alummahnow.net/internal/counter-drain/' + 'a'.repeat(64), key: 'internal-key'}]);
  } finally {
    globalThis.fetch = original;
  }
});

test('the proxy Worker calls a bound source Worker directly, never its public hostname', async () => {
  const {proxyAllow, proxyServices} = await import('./proxy.ts');
  const worker = (await import('./proxy-worker.mjs')).default as {fetch(request: Request, env: Record<string, unknown>): Promise<Response>};
  const bearer = 'f'.repeat(64);
  const bound: {service: string; url: string; key: string | null; method: string}[] = [];
  const service = (name: string) => ({fetch: async (url: string, init: RequestInit = {}) => {
    bound.push({service: name, url, key: new Headers(init.headers).get('x-api-key'), method: String(init.method)});
    return Response.json({pending: 0});
  }});
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('the public hostname must not be called'); }) as typeof fetch;
  try {
    const env = {RELAY_AUTH: bearer, INTERNAL_KEY: {get: async () => 'internal-key'}, PROXY_ALLOW: JSON.stringify(proxyAllow('prod')),
      COMMS: service('COMMS'), ADMIN_API: service('ADMIN_API')};
    const call = (body: unknown) => worker.fetch(new Request('https://proxy.example/forward', {
      method: 'POST', headers: {authorization: 'Bearer ' + bearer}, body: JSON.stringify(body)}), env);
    const drain = 'https://realtime.alummahnow.net/internal/counter-drain/' + 'a'.repeat(64);
    assert.deepEqual(await (await call({url: drain, method: 'POST'})).json(), {status: 200, body: {pending: 0}});
    assert.equal((await call({url: 'https://admin.api.alummahnow.net/internal/errors', method: 'POST', body: '{}'})).status, 200);
    assert.equal((await call({url: 'https://admin.api.alummahnow.net/internal/other', method: 'POST'})).status, 403);
    assert.deepEqual(bound, [{service: 'COMMS', url: drain, key: 'internal-key', method: 'POST'},
      {service: 'ADMIN_API', url: 'https://admin.api.alummahnow.net/internal/errors', key: 'internal-key', method: 'POST'}]);
  } finally {
    globalThis.fetch = original;
  }
  const workers = ['al-ummah-now-comms', 'al-ummah-admin-api', 'al-ummah-now-web'].map(name => ({name, storeSecrets: []}));
  assert.deepEqual(proxyServices({env: 'prod', workers} as never),
    [{binding: 'COMMS', service: 'al-ummah-now-comms'}, {binding: 'ADMIN_API', service: 'al-ummah-admin-api'}]);
  assert.deepEqual(proxyServices({env: 'qa', workers: [{name: 'al-ummah-now-comms-qa'}]} as never), [{binding: 'COMMS', service: 'al-ummah-now-comms-qa'}]);
});

test('hooks come only from the repository and run with a minimal environment', async () => {
  const {loadHooks} = await import('./cutover.ts');
  const repo = temp('hooks-repo');
  const state = temp('hooks-state');
  try {
    // A hooks.json in the synced state is never read.
    writeFileSync(join(state, 'hooks.json'), JSON.stringify({preflight: ['sh', '-c', 'touch pwned']}));
    assert.throws(() => loadHooks(repo, ['preflight']), /missing from scripts\/cf-move\/hooks.json/);
    mkdirSync(join(repo, 'scripts', 'cf-move'), {recursive: true});
    writeFileSync(join(repo, 'scripts', 'cf-move', 'hooks.json'), JSON.stringify({preflight: ['sh', '-c', 'env > env.txt']}));
    const hook = loadHooks(repo, ['preflight'], {PATH: process.env.PATH, CLOUDFLARE_API_TOKEN: 'leak', CF_MOVE_TARGET_API_TOKEN: 'leak'});
    hook('preflight', {CF_MOVE_BUCKET: 'b'});
    const env = readFileSync(join(repo, 'env.txt'), 'utf8');
    assert.equal(env.includes('leak'), false);
    assert.match(env, /CF_MOVE_BUCKET=b/);
    assert.equal(existsSync(join(state, 'pwned')), false);
  } finally {
    rmSync(repo, {recursive: true, force: true});
    rmSync(state, {recursive: true, force: true});
  }
});

test('the switch stores no token; retire mints a short-lived one when it can and revokes it', async () => {
  const {recordFlip, retireClient} = await import('./flip.ts');
  const dir = temp('flip');
  try {
    writeFileSync(join(dir, 'source.json'), JSON.stringify({version: 1, account: source, tokenId: 't', recordedAt: ''}));
    recordFlip(dir);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')).flip), ['at']);
    const calls: string[] = [];
    const cf = new Cloudflare(source, 'old', (async (input: string | URL | Request, init: RequestInit = {}) => {
      calls.push((init.method ?? 'GET') + ' ' + new URL(String(input)).pathname);
      return Response.json({success: false, errors: [{code: 9109}]}, {status: 403});
    }) as typeof fetch, async () => {});
    const logs: string[] = [];
    const result = await retireClient(cf, 'r1', () => {}, line => logs.push(line));
    assert.equal(result.client, cf, 'falls back to the source token when it cannot mint');
    assert.ok(calls.every(call => !call.startsWith('PUT') && !call.includes('/secrets')), 'no secret is stored anywhere');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('D1 Wrangler failures never carry Wrangler output', async () => {
  const {wrangler} = await import('./copy.ts');
  const failing = (() => {
    const error = Object.assign(new Error('Command failed'), {status: 2, stderr: Buffer.from('INSERT INTO users VALUES ("owner@example.com")')});
    throw error;
  }) as never;
  assert.throws(() => wrangler(['d1', 'export'], '/tmp/x.json', source, 'token', failing), (error: Error) => {
    assert.equal(error.message, 'Wrangler d1 export failed (exit 2).');
    return true;
  });
  const coded = (() => {
    throw Object.assign(new Error('Command failed'), {status: 1, stderr: Buffer.from(
      '✘ [ERROR] near "owner@example.com": syntax error at offset 9: SQLITE_ERROR [code: 7500]\nstatement too long: SQLITE_TOOBIG')});
  }) as never;
  assert.throws(() => wrangler(['d1', 'execute'], '/tmp/x.json', source, 'token', coded), (error: Error) => {
    assert.equal(error.message, 'Wrangler d1 execute failed (exit 1; SQLITE_ERROR, SQLITE_TOOBIG, statement too long, syntax error).');
    assert.ok(!error.message.includes('owner@example.com'));
    return true;
  });
});

test('the public DNS review shows no record contents, expressions, descriptions or error strings', async () => {
  const {dnsReviewReport} = await import('./review.ts');
  const data = dashboard();
  (data.results['alummahnow.net/dns'] as Item[]).push({id: 'r5', type: 'TXT', name: 'alummahnow.net', content: 'v=spf1 include:_spf.protonmail.ch ~all', proxied: false});
  const entry = {inventory: {env: 'prod'} as never, dashboard: data};
  const redacted = dnsReviewReport([entry], undefined, {full: false});
  for (const secret of ['protonmail', '(http.host eq', 'Queue missing', '403', '"go"']) {
    assert.equal(redacted.includes(secret), false, 'redacted review leaks ' + secret);
  }
  assert.match(redacted, /hosts: go\.alummahnow\.net/);
  assert.match(redacted, /old\.alummahnow\.net/);
  const full = dnsReviewReport([entry], undefined, {full: true});
  assert.ok(full.includes('protonmail') && full.includes('(http.host eq'));
});

test('create payloads leave out fields the source reports as null', () => {
  assert.deepEqual(pick({name: 'db', jurisdiction: null, version: 'production'}, ['name', 'jurisdiction']), {name: 'db'});
  assert.deepEqual(pick({jurisdiction: 'eu'}, ['jurisdiction']), {jurisdiction: 'eu'});
});

test('a failed infrastructure create carries Cloudflare\'s reason; reads and secret writes do not', async () => {
  const request = (async () => new Response(JSON.stringify({success: false, errors: [{code: 7400, message: 'Invalid jurisdiction'}]}),
    {status: 400})) as typeof fetch;
  const cf = new Cloudflare(target, 'tok', request, async () => {});
  await assert.rejects(cf.write('POST', cf.account + '/d1/database', {name: 'db'}), /7400\): Invalid jurisdiction$/);
  await assert.rejects(cf.write('POST', cf.account + '/secrets_store/stores/x/secrets', []), (error: Error) => !/Invalid/.test(error.message));
  await assert.rejects(cf.get(cf.account + '/d1/database/x'), (error: Error) => !/Invalid/.test(error.message));
});

test('only the address record of a custom domain is generated; apex mail records are imported', () => {
  const dashboard = {results: {
    workerDomains: [{hostname: 'example.net', service: 'www'}],
    'r2/media/domains/custom': {domains: [{domain: 'media.example.net'}]},
  }} as unknown as Dashboard;
  const hosts = generatedHosts([dashboard]);
  assert.equal(isGenerated({type: 'AAAA', name: 'example.net'}, hosts), true);
  assert.equal(isGenerated({type: 'CNAME', name: 'media.example.net'}, hosts), true);
  assert.equal(isGenerated({type: 'MX', name: 'example.net'}, hosts), false);
  assert.equal(isGenerated({type: 'TXT', name: 'example.net'}, hosts), false);
  assert.equal(isGenerated({type: 'AAAA', name: 'other.example.net'}, hosts), false);
});

test('Super Slurper runs on the minted R2 Write token; a refused job falls back to a byte-for-byte copy on the runner', async () => {
  const { dataCopy } = await import('./copy.ts');
  const calls: {url: string; method: string; auth: string}[] = [];
  const copied = new Set<string>();
  // Raw (byte-exact) transfers are faked here; listing goes through the fetch stub below.
  class FakeS3 extends S3 {
    override async copyTo(_target: S3, _bucket: string, key: string) {
      copied.add(key);
      return 1;
    }
    override async sha256() {
      return {sha256: 'same', size: 1};
    }
  }
  const original = globalThis.fetch;
  const json = (result: unknown, status = 200) => new Response(JSON.stringify({success: status < 400, result, errors: status < 400 ? [] : [{code: 10000}]}), {status});
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const full = new URL(String(input));
    const url = full.origin + full.pathname;
    const method = init.method ?? 'GET';
    const auth = new Headers(init.headers).get('authorization') ?? '';
    calls.push({url, method, auth});
    if (full.hostname.endsWith('.r2.cloudflarestorage.com')) {
      const listed = full.hostname.startsWith(source) || copied.has('a') ? '<Contents><Key>a</Key><Size>1</Size><ETag>"x"</ETag></Contents>' : '';
      return new Response(`<ListBucketResult>${listed}<IsTruncated>false</IsTruncated></ListBucketResult>`);
    }
    if (url.endsWith('/tokens/permission_groups')) return json([{id: 'g-write', name: 'Workers R2 Storage Write', scopes: ['com.cloudflare.api.account']}]);
    if (method === 'POST' && url.endsWith(`/accounts/${target}/tokens`)) return json({id: 'minted-id', value: 'minted-value'});
    if (url.endsWith('/tokens/verify')) return json({id: 'minted-id', status: 'active'});
    if (url.endsWith('/tokens/minted-id') && method === 'GET') {
      return json({policies: [{effect: 'allow', resources: {['com.cloudflare.api.account.' + target]: '*'}, permission_groups: [{id: 'g-write'}]}],
        expires_on: new Date(Date.now() + 3600_000).toISOString()});
    }
    if (url.endsWith('/tokens/minted-id') && method === 'DELETE') return json({});
    if (url.endsWith('/slurper/jobs')) return json(null, 403);
    throw new Error('unexpected ' + method + ' ' + url);
  }) as typeof fetch;
  process.env.CF_MOVE_SOURCE_R2_KEY = 'src-key';
  process.env.CF_MOVE_SOURCE_R2_SECRET = 'src-secret';
  const previousPath = process.env.PATH;
  process.env.PATH = '/nonexistent';
  const lines: string[] = [];
  try {
    const bucket = {kind: 'r2', name: 'media', policy: 'copy', bindings: [], refs: []};
    const report = await dataCopy(new Cloudflare(source, 'source-token'), new Cloudflare(target, 'owner-token'), {source: 'source-token', target: 'owner-token'},
      {env: 'qa', resources: [bucket]} as never, {} as IdMap, temp('slurp'), {final: false, fallback: false, run: '1', log: line => lines.push(line),
        makeS3: (endpoint, credentials) => new FakeS3(endpoint, credentials)});
    assert.equal((report.verify[0] as {verified: number}).verified, 1);
  } finally {
    globalThis.fetch = original;
    process.env.PATH = previousPath;
    delete process.env.CF_MOVE_SOURCE_R2_KEY;
    delete process.env.CF_MOVE_SOURCE_R2_SECRET;
  }
  const slurp = calls.find(call => call.url.endsWith('/slurper/jobs'));
  assert.equal(slurp?.auth, 'Bearer minted-value', 'the job is created with the minted R2 Write token, not the owner token');
  assert.ok(lines.includes('Super Slurper refused the job (HTTP 403). Related permission groups in the account: Workers R2 Storage Write.'));
  assert.ok(lines.includes('Copying on the runner instead.'));
  assert.ok(lines.some(line => /^R2 media: 1 objects \(1 B\); copied 1 \(1 B\), 0 already there; [\d.]+ s, ([\d.]+ GB\/h|n\/a)\.$/.test(line)), lines.join('\n'));
  assert.ok(lines.some(line => /^R2 total: 1 B copied in \d+ s/.test(line)));
  assert.deepEqual([...copied], ['a']);
  assert.ok(calls.some(call => call.method === 'DELETE' && call.url.endsWith('/tokens/minted-id')), 'the minted token is revoked');
});

test('Super Slurper progress is logged per job and a job with no progress fails the step', async () => {
  const { slurpAll } = await import('./copy.ts');
  let now = 0;
  const request = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    const ok = (result: unknown) => new Response(JSON.stringify({success: true, result, errors: []}));
    if ((init.method ?? 'GET') === 'POST') return ok({id: 'job-1'});
    if (path.endsWith('/progress')) return ok({objects: 10, transferredObjects: 3, skippedObjects: 0, failedObjects: 0});
    return ok({id: 'job-1', status: 'running', target: {bucket: 'media'}});
  }) as typeof fetch;
  const cf = new Cloudflare(target, 'minted', request, async () => {});
  const keys = {accessKeyId: 'k', secretAccessKey: 's'};
  const lines: string[] = [];
  await assert.rejects(slurpAll(cf, {source: keys, target: keys, notes: [], release: async () => {}}, source,
    [{kind: 'r2', name: 'media', policy: 'copy', bindings: [], refs: []} as never], temp('progress'), line => lines.push(line),
    Number.MAX_SAFE_INTEGER, async ms => void (now += ms), () => now), /media made no progress for 20 minutes \(status running, 3 of 10 objects handled\)/);
  assert.ok(lines.includes('Super Slurper: media running, 3 transferred, 0 skipped, 0 failed of 10 objects'));
  assert.ok(lines.every(line => !line.includes('"s"') && !line.includes('secret')));
});

test('direct copies and checksums use the stored bytes of gzip-encoded objects, with their headers', async () => {
  const { createServer } = await import('node:http');
  const { gzipSync } = await import('node:zlib');
  const stored = gzipSync(Buffer.from('{"message":"hello"}'));
  const received: {headers: Record<string, string | string[] | undefined>; body: Buffer}[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      assert.match(String(req.headers.authorization), /^AWS4-HMAC-SHA256 /);
      if (req.method === 'GET') {
        res.writeHead(200, {'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(stored.length),
          'x-amz-meta-origin': 'messages', 'cache-control': 'no-store'});
        res.end(stored);
      } else {
        received.push({headers: req.headers, body: Buffer.concat(chunks)});
        res.writeHead(200, {etag: '"e"'});
        res.end();
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    const from = new S3(endpoint, {accessKeyId: 'k', secretAccessKey: 's'});
    const to = new S3(endpoint, {accessKeyId: 'k2', secretAccessKey: 's2'});
    assert.equal(await from.copyTo(to, 'messages-qa', '2026-11-07T18-55-02.57d9a535'), stored.length);
    assert.deepEqual(received[0].body, stored, 'the stored gzip bytes are copied, not decompressed');
    assert.equal(received[0].headers['content-encoding'], 'gzip');
    assert.equal(received[0].headers['content-type'], 'application/json');
    assert.equal(received[0].headers['x-amz-meta-origin'], 'messages');
    assert.equal(received[0].headers['cache-control'], 'no-store');
    assert.equal(received[0].headers['content-length'], String(stored.length));
    assert.equal(received[0].headers['transfer-encoding'], undefined);
    const digest = await from.sha256('messages-qa', 'x');
    assert.deepEqual(digest, {sha256: createHash('sha256').update(stored).digest('hex'), size: stored.length});
  } finally {
    server.close();
  }
});

function fakeBucket(keys: string[], copyTo: (key: string, onBytes: (n: number) => void) => Promise<number>, present: string[] = []) {
  class Fake extends S3 {
    override async list(_bucket: string, _prefix = '', _limit = Infinity, onPage: () => void = () => {}) {
      onPage();
      const names = this.endpoint.includes(source) ? keys : present;
      return names.map(key => ({key, size: 1, lastModified: '', etag: ''}));
    }
    override async copyTo(_target: S3, _bucket: string, key: string, onBytes: (n: number) => void = () => {}) {
      return copyTo(key, onBytes);
    }
  }
  return (endpoint: string, credentials: {accessKeyId: string; secretAccessKey: string}) => new Fake(endpoint, credentials);
}
const bucketKeys = {source: {accessKeyId: 'k', secretAccessKey: 's'}, target: {accessKeyId: 'k', secretAccessKey: 's'}};
const media = {kind: 'r2', name: 'media', policy: 'copy', bindings: [], refs: []} as never;

test('a runner copy with no progress fails the bucket within the stall window, naming a key', async () => {
  const { copyBucket } = await import('./copy.ts');
  const begun = Date.now();
  await assert.rejects(copyBucket(media, bucketKeys, {source, target}, fakeBucket(['a/1.js.map'], () => new Promise(() => {})),
    {stallMs: 100, tickMs: 10}), /^Error: R2 copy stalled: media made no progress for 0.1 s \(sample key: a\/1.js.map\)\.$/);
  assert.ok(Date.now() - begun < 2000);
});

test('listing gets a longer stall window than transfers: a slow page passes, a hung listing fails still listing', async () => {
  const { copyBucket } = await import('./copy.ts');
  const listing = (pageMs: number) => {
    class Slow extends S3 {
      override async list(_bucket: string, _prefix = '', _limit = Infinity, onPage: () => void = () => {}) {
        for (let page = 0; page < 3; page++) {
          await new Promise(resolve => setTimeout(resolve, pageMs));
          onPage();
        }
        return this.endpoint.includes(source) ? [{key: 'k', size: 1, lastModified: '', etag: ''}] : [];
      }
      override async copyTo() {
        return 1;
      }
    }
    return (endpoint: string, credentials: {accessKeyId: string; secretAccessKey: string}) => new Slow(endpoint, credentials);
  };
  // Pages slower than the transfer window but within the listing one (rehearsal 46711240554).
  const result = await copyBucket(media, bucketKeys, {source, target}, listing(60), {stallMs: 30, listStallMs: 200, tickMs: 5});
  assert.equal(result.copied, 1);
  await assert.rejects(copyBucket(media, bucketKeys, {source, target}, listing(10_000), {stallMs: 30, listStallMs: 100, tickMs: 5}),
    /^Error: R2 copy stalled: media made no progress for 0.1 s \(sample key: none, still listing\)\.$/);
});

test('a list page that R2 answers with a retryable error counts as alive while it is retried', async () => {
  let calls = 0;
  let pages = 0;
  const s3 = new S3('https://r2.example', {accessKeyId: 'k', secretAccessKey: 's'}, (async () => {
    calls++;
    return calls < 3 ? new Response('busy', {status: 503}) :
      new Response('<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key><Size>1</Size></Contents></ListBucketResult>');
  }) as typeof fetch, async () => {});
  const objects = await s3.list('media', '', Infinity, () => void pages++);
  assert.deepEqual(objects.map(object => object.key), ['a']);
  assert.equal(pages, 3, 'two retries and the page itself');
});

test('streamed bytes count as progress, so a long object is not a stall', async () => {
  const { copyBucket } = await import('./copy.ts');
  const result = await copyBucket(media, bucketKeys, {source, target}, fakeBucket(['big'], async (_key, onBytes) => {
    for (let i = 0; i < 10; i++) {
      await new Promise(resolve => setTimeout(resolve, 40));
      onBytes(1);
    }
    return 10;
  }), {stallMs: 100, tickMs: 10});
  assert.deepEqual({copied: result.copied, bytes: result.bytes, present: result.present}, {copied: 1, bytes: 10, present: 0});
});

test('a 501 fails the bucket at once with the key and R2\'s answer; present objects are skipped', async () => {
  const { copyBucket } = await import('./copy.ts');
  const tried: string[] = [];
  await assert.rejects(copyBucket(media, bucketKeys, {source, target}, fakeBucket(['done', 'x'], async key => {
    tried.push(key);
    throw new S3Error(501, 'PUT media/…', 'NotImplemented', 'Header x-amz-foo is not implemented');
  }, ['done']), {stallMs: 60_000}), /^Error: R2 copy failed: media key x: R2 PUT media\/… failed \(HTTP 501, NotImplemented: Header x-amz-foo is not implemented\)$/);
  assert.deepEqual(tried, ['x']);
});

test('the rclone probe runs once on the first object to copy, with the watchdog paused', async () => {
  const { copyBucket } = await import('./copy.ts');
  const probed: string[] = [];
  const result = await copyBucket(media, bucketKeys, {source, target}, fakeBucket(['p', 'q'], async () => 1), {stallMs: 50, tickMs: 5,
    probe: key => {
      probed.push(key);
      const until = Date.now() + 150;
      while (Date.now() < until) { /* a slow probe must not trip the watchdog */ }
    }});
  assert.deepEqual(probed, ['p']);
  assert.equal(result.copied, 2);
});

test('copyTo retries a dropped connection but not a 501', async () => {
  const { createServer } = await import('node:http');
  let puts = 0;
  let mode: 'drop-once' | '501' = 'drop-once';
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, {'content-length': '2', 'content-type': 'text/plain'});
        return res.end('ok');
      }
      puts++;
      if (mode === 'drop-once' && puts === 1) return req.socket.destroy();
      if (mode === '501') {
        res.writeHead(501);
        return res.end('<Error><Code>NotImplemented</Code><Message>Not Implemented</Message></Error>');
      }
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    const keys = {accessKeyId: 'k', secretAccessKey: 's'};
    const from = new S3(endpoint, keys, fetch, async () => {});
    const to = new S3(endpoint, keys, fetch, async () => {});
    let streamed = 0;
    assert.equal(await from.copyTo(to, 'b', 'k', n => void (streamed += n)), 2);
    assert.equal(puts, 2);
    assert.equal(streamed >= 2, true);
    mode = '501';
    puts = 0;
    await assert.rejects(from.copyTo(to, 'b', 'k'), /HTTP 501, NotImplemented: Not Implemented/);
    assert.equal(puts, 1, 'a 501 is not retried');
  } finally {
    server.close();
  }
});

test('verification trusts equal MD5 ETags except in evidence buckets, and streams SHA-256 otherwise', async () => {
  const { r2Verify } = await import('./copy.ts');
  const md5 = (seed: string) => seed.repeat(32).slice(0, 32);
  let hashed = 0;
  const targetEtags: Record<string, string> = {a: md5('a'), b: md5('c'), m: 'abc-2'};
  class Fake extends S3 {
    override async list() {
      const onSource = this.endpoint.includes(source);
      return ['a', 'b', 'm'].map(key => ({key, size: 3, lastModified: '2026-01-01T00:00:00Z', etag: onSource ? (key === 'm' ? 'abc-2' : md5(key)) : targetEtags[key]}));
    }
    override async sha256() {
      hashed++;
      return {sha256: 'same', size: 3};
    }
  }
  const make = (endpoint: string, credentials: {accessKeyId: string; secretAccessKey: string}) => new Fake(endpoint, credentials);
  const access = {...bucketKeys, notes: [], release: async () => {}};
  const lines: string[] = [];
  const plain = await r2Verify({kind: 'r2', name: 'media', policy: 'copy', bindings: [], refs: []} as never, access, {source, target}, temp('verify'),
    {final: false, copyStartedAt: '2026-11-30T00:00:00Z'}, line => lines.push(line), make);
  assert.deepEqual({verified: plain.verified, byEtag: plain.verifiedByEtag, hashed}, {verified: 3, byEtag: 1, hashed: 4},
    'a by ETag; b (ETag differs) and m (multipart) by SHA-256 on both sides');
  assert.ok(lines.includes('R2 media: 3/3 objects verified (9 bytes; 1 by MD5 ETag, 2 by SHA-256).'), lines.join('\n'));
  hashed = 0;
  const evidence = await r2Verify({kind: 'r2', name: 'al-ummah-now-csam-evidence-qa', policy: 'preserve', bindings: [], refs: []} as never, access,
    {source, target}, temp('verify-evidence'), {final: false, copyStartedAt: '2026-11-30T00:00:00Z'}, () => {}, make);
  assert.deepEqual({verified: evidence.verified, byEtag: evidence.verifiedByEtag, hashed}, {verified: 3, byEtag: 0, hashed: 6},
    'evidence objects are always hashed');
});

test('the copied byte total adds every object under concurrency', async () => {
  const { copyBucket } = await import('./copy.ts');
  const keys = Array.from({length: 50}, (_, i) => 'k' + i);
  const result = await copyBucket(media, bucketKeys, {source, target}, fakeBucket(keys, async () => {
    await new Promise(resolve => setTimeout(resolve, Math.random() * 5));
    return 7;
  }));
  assert.deepEqual({copied: result.copied, bytes: result.bytes}, {copied: 50, bytes: 350});
});

test('a source object deleted after the listing is counted, not a failure; a target 404 still fails', async () => {
  const { copyBucket } = await import('./copy.ts');
  const result = await copyBucket(media, bucketKeys, {source, target}, fakeBucket(['gone', 'kept'], async key => {
    if (key === 'gone') throw new S3Error(404, 'GET media/…', 'NoSuchKey');
    return 1;
  }), {stallMs: 60_000});
  assert.deepEqual({copied: result.copied, vanished: result.vanished}, {copied: 1, vanished: 1});
  await assert.rejects(copyBucket(media, bucketKeys, {source, target}, fakeBucket(['x'], async () => {
    throw new S3Error(404, 'PUT media/…', 'NoSuchBucket');
  }), {stallMs: 60_000}), /R2 copy failed: media key x: R2 PUT media\/… failed \(HTTP 404, NoSuchBucket\)/);
});

test('a target copy is stale when missing, resized, older than the source or a different plain MD5', async () => {
  const { stale } = await import('./copy.ts');
  const object = (etag: string, lastModified: string, size = 3) => ({key: 'k', size, lastModified, etag});
  const md5 = 'a'.repeat(32);
  const source = object(md5, '2026-11-30T01:00:00.000Z');
  assert.equal(stale(source, undefined), true);
  assert.equal(stale(source, object(md5, '2026-11-30T02:00:00.000Z', 4)), true);
  assert.equal(stale(source, object(md5, '2026-11-30T00:59:00.000Z')), true, 'rewritten at the source after the copy');
  assert.equal(stale(source, object('b'.repeat(32), '2026-11-30T02:00:00.000Z')), true);
  assert.equal(stale(source, object(md5, '2026-11-30T02:00:00.000Z')), false);
  assert.equal(stale(object('abc-2', '2026-11-30T01:00:00.000Z'), object('c'.repeat(32), '2026-11-30T02:00:00.000Z')), false,
    'a multipart source ETag is not compared');
});

test('the final pass removes target-only objects from the new account, except in evidence buckets', async () => {
  const { r2Verify } = await import('./copy.ts');
  const md5 = 'a'.repeat(32);
  const deleted: {endpoint: string; key: string}[] = [];
  class Fake extends S3 {
    override async list() {
      const keys = this.endpoint.includes(source) ? ['kept'] : ['kept', 'gone-1', 'gone-2'];
      return keys.map(key => ({key, size: 1, lastModified: '2026-01-01T00:00:00Z', etag: md5}));
    }
    override async sha256() {
      return {sha256: 'same', size: 1};
    }
    override async delete(_bucket: string, key: string) {
      deleted.push({endpoint: this.endpoint, key});
    }
  }
  const make = (endpoint: string, credentials: {accessKeyId: string; secretAccessKey: string}) => new Fake(endpoint, credentials);
  const access = {...bucketKeys, notes: [], release: async () => {}};
  const lines: string[] = [];
  const report = await r2Verify({kind: 'r2', name: 'sourcemaps', policy: 'copy', bindings: [], refs: []} as never, access, {source, target},
    temp('final-extras'), {final: true, copyStartedAt: '2026-11-30T00:00:00Z'}, line => lines.push(line), make);
  assert.equal(report.removedTargetObjects, 2);
  assert.deepEqual(deleted.map(d => d.key).sort(), ['gone-1', 'gone-2']);
  assert.ok(deleted.every(d => d.endpoint.includes(target) && !d.endpoint.includes(source)), 'only the new account is written');
  assert.ok(lines.includes('R2 sourcemaps: removed 2 target-only objects from the new account (deleted at the source).'));
  deleted.length = 0;
  const evidence = await r2Verify({kind: 'r2', name: 'al-ummah-now-csam-evidence-qa', policy: 'preserve', bindings: [], refs: []} as never, access,
    {source, target}, temp('final-evidence'), {final: true, copyStartedAt: '2026-11-30T00:00:00Z'}, () => {}, make);
  assert.equal(evidence.removedTargetObjects, 0);
  assert.equal(deleted.length, 0, 'evidence buckets are never pruned');
  const initial = await r2Verify({kind: 'r2', name: 'sourcemaps', policy: 'copy', bindings: [], refs: []} as never, access, {source, target},
    temp('initial-extras'), {final: false, copyStartedAt: '2026-11-30T00:00:00Z'}, () => {}, make);
  assert.equal(initial.removedTargetObjects, 0);
  assert.equal(deleted.length, 0, 'the initial pass only reports extras');
});

test('a refusal can be diagnosed from the names of the groups the token holds', async () => {
  const { tokenGroupNames } = await import('./tokens.ts');
  const request = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    const ok = (result: unknown) => new Response(JSON.stringify({success: true, result, errors: []}));
    if (path.endsWith('/tokens/verify')) return ok({id: 'own', status: 'active'});
    if (path.endsWith('/tokens/own')) return ok({policies: [{permission_groups: [{id: 'g1', name: 'Zone Read'}, {id: 'g2'}]}]});
    if (path.endsWith('/tokens/permission_groups')) return ok([{id: 'g2', name: 'DNS Write'}]);
    throw new Error('unexpected ' + path);
  }) as typeof fetch;
  assert.deepEqual(await tokenGroupNames(new Cloudflare(target, 'tok', request, async () => {})), ['DNS Write', 'Zone Read']);
});

test('a dropped connection is retried for KV reads and PUTs, never for a POST', async () => {
  const account = 'b'.repeat(32);
  const flaky = (fails: number, ok: () => Response) => {
    let calls = 0;
    const request = (async () => {
      if (++calls <= fails) throw new TypeError('fetch failed');
      return ok();
    }) as typeof fetch;
    return {cf: new Cloudflare(account, 'tok', request, async () => {}), calls: () => calls};
  };
  // Rehearsal 46736482810: one bare "fetch failed" ended a 70,950-key KV copy after 55 minutes.
  const read = flaky(2, () => new Response('value'));
  const value = await read.cf.kvValue(`/accounts/${account}/storage/kv/namespaces/ns/values/k`);
  assert.equal(new TextDecoder().decode(value), 'value');
  assert.equal(read.calls(), 3);
  const put = flaky(1, () => Response.json({success: true, result: {}}));
  await put.cf.write('PUT', `/accounts/${account}/storage/kv/namespaces/ns/bulk`, []);
  assert.equal(put.calls(), 2);
  const post = flaky(1, () => Response.json({success: true, result: {}}));
  await assert.rejects(post.cf.write('POST', `/accounts/${account}/queues`, {}), /failed while connecting to Cloudflare/);
  assert.equal(post.calls(), 1);
  const dead = flaky(99, () => new Response('never'));
  await assert.rejects(dead.cf.kvValue(`/accounts/${account}/storage/kv/namespaces/ns/values/k`), /KV value read failed while connecting/);
  assert.equal(dead.calls(), 10);
});

type KvEntry = { value: string; expiration?: number; metadata?: unknown };
function kvClients(initialSource: Record<string, KvEntry>, hooks: {
  onSecondSourceList?: (srcMap: Map<string, KvEntry>, dstMap: Map<string, KvEntry>) => void;
  onAfterBulkPut?: (srcMap: Map<string, KvEntry>, dstMap: Map<string, KvEntry>) => void;
} = {}) {
  const srcNs = '1'.repeat(32);
  const dstNs = '2'.repeat(32);
  const srcMap = new Map(Object.entries(initialSource));
  const dstMap = new Map<string, KvEntry>();
  let sourceListCalls = 0;
  let bulkCalls = 0;

  const make = (account: string, isSource: boolean) => new Cloudflare(account, 'tok', async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    const map = isSource ? srcMap : dstMap;
    if (method === 'GET' && path.endsWith('/keys')) {
      if (isSource) {
        sourceListCalls++;
        if (sourceListCalls === 2) hooks.onSecondSourceList?.(srcMap, dstMap);
      }
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      // The real API refuses a limit under 10 (code 10028).
      if (limit < 10) return Response.json({success: false, errors: [{code: 10028}], result: null}, {status: 400});
      const result = [...map.entries()].slice(0, limit).map(([name, entry]) => ({
        name,
        expiration: entry.expiration,
        ...(entry.metadata !== undefined ? {metadata: entry.metadata} : {}),
      }));
      return Response.json({success: true, result, result_info: {}});
    }
    if (method === 'GET' && path.includes('/values/')) {
      const key = decodeURIComponent(path.split('/values/').at(-1)!);
      const entry = map.get(key);
      if (!entry) return new Response('missing', {status: 404});
      return new Response(entry.value);
    }
    if (method === 'PUT' && path.endsWith('/bulk') && !isSource) {
      bulkCalls++;
      const rows = JSON.parse(String(init?.body)) as {key: string; value: string; expiration?: number; metadata?: unknown}[];
      for (const row of rows) {
        dstMap.set(row.key, {
          value: Buffer.from(row.value, 'base64').toString('utf8'),
          expiration: row.expiration,
          ...(row.metadata !== undefined ? {metadata: row.metadata} : {}),
        });
      }
      hooks.onAfterBulkPut?.(srcMap, dstMap);
      return Response.json({success: true, result: {successful_key_count: rows.length, unsuccessful_keys: []}});
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }, async () => {});

  return {
    source: make(source, true),
    target: make(target, false),
    srcNs,
    dstNs,
    srcMap,
    dstMap,
    stats: () => ({sourceListCalls, bulkCalls}),
  };
}

test('copyKv fails with safe diagnostics when a key is written or mutated during copy', async () => {
  const secretKey = 't:secret-token-name-never-log';
  const secretValue = 'secret-token-value-never-log';
  const written = kvClients({kept: {value: 'ok'}}, {
    onSecondSourceList: src => { src.set(secretKey, {value: secretValue}); },
  });
  const logs: string[] = [];
  let err: Error | undefined;
  try {
    await copyKv(written.source, written.target, 'TOKEN_REVOCATIONS', written.srcNs, written.dstNs, Date.now() + 60_000,
      undefined, async () => {}, line => logs.push(line));
  } catch (caught) {
    err = caught as Error;
  }
  assert.ok(err, 'expected verification failure when key is written during copy');
  assert.match(err.message, /KV TOKEN_REVOCATIONS: verification failed after checking \d+\/2 keys/);
  assert.match(err.message, new RegExp(`key hash ${kvKeyHash(secretKey)}`));
  assert.match(err.message, /reason: missing in target/);
  assert.ok(!err.message.includes(secretKey) && !err.message.includes(secretValue));
  assert.ok(logs.includes(err.message));

  const mutated = kvClients({[secretKey]: {value: 'initial'}}, {
    onSecondSourceList: src => { src.set(secretKey, {value: secretValue}); },
  });
  await assert.rejects(
    copyKv(mutated.source, mutated.target, 'TOKEN_REVOCATIONS', mutated.srcNs, mutated.dstNs, Date.now() + 60_000,
      undefined, async () => {}),
    new RegExp(`KV TOKEN_REVOCATIONS: verification failed after checking 1/1 keys \\(key hash ${kvKeyHash(secretKey)}, reason: value differs\\)`),
  );

  const deletedSource = kvClients({[secretKey]: {value: 'v1'}}, {
    onSecondSourceList: src => {
      // Simulate key listed in second listing, then removed before value read.
      queueMicrotask(() => src.delete(secretKey));
    },
  });
  await assert.rejects(
    copyKv(deletedSource.source, deletedSource.target, 'TOKEN_REVOCATIONS', deletedSource.srcNs, deletedSource.dstNs, Date.now() + 60_000,
      undefined, async () => {}),
    new RegExp(`key hash ${kvKeyHash(secretKey)}, reason: missing in source`),
  );

  const future = Math.floor(Date.now() / 1000) + 3600;
  const expiredDiff = kvClients({[secretKey]: {value: 'v1', expiration: future}}, {
    onAfterBulkPut: (_src, dst) => { dst.set(secretKey, {value: 'v1', expiration: future + 60}); },
  });
  await assert.rejects(
    copyKv(expiredDiff.source, expiredDiff.target, 'TOKEN_REVOCATIONS', expiredDiff.srcNs, expiredDiff.dstNs, Date.now() + 60_000,
      undefined, async () => {}),
    new RegExp(`key hash ${kvKeyHash(secretKey)}, reason: expiration differs`),
  );
});

test('copyKv checkpoints verified namespaces, re-copies if source changed, and clearKvCheckpoints resets them', async () => {
  const dir = temp('kv-checkpoint');
  try {
    const client = kvClients({alpha: {value: '1'}, beta: {value: '2'}});
    const logs: string[] = [];
    const first = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {}, line => logs.push(line));
    assert.equal(first, 2);
    assert.equal(client.stats().bulkCalls, 1);
    assert.equal(existsSync(join(dir, 'kv-AUTH_STORAGE.json')), true);

    const second = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {}, line => logs.push(line));
    assert.equal(second, 2);
    assert.equal(client.stats().bulkCalls, 1, 'second run skips copy when checkpoint fingerprint matches and target is non-empty');
    assert.ok(logs.some(line => line.includes('KV AUTH_STORAGE: already verified (2 keys, fingerprint matched), skipping.')));

    // Source changes after checkpoint -> fingerprint differs -> must re-copy instead of skipping.
    client.srcMap.set('gamma', {value: '3'});
    const changed = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {}, line => logs.push(line));
    assert.equal(changed, 3);
    assert.equal(client.stats().bulkCalls, 2);
    assert.ok(logs.some(line => line.includes('KV AUTH_STORAGE: source listing changed since checkpoint, recopying.')));

    // Source metadata changes after checkpoint (same key names) -> fingerprint differs -> must re-copy instead of skipping.
    client.srcMap.set('gamma', {value: '3', metadata: {b: 2, a: 1}});
    const metaAdded = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {}, line => logs.push(line));
    assert.equal(metaAdded, 3);
    assert.equal(client.stats().bulkCalls, 3);

    // Same metadata object with keys in different insertion order produces the same canonical fingerprint -> skips.
    client.srcMap.set('gamma', {value: '3', metadata: {a: 1, b: 2}});
    const metaReordered = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {}, line => logs.push(line));
    assert.equal(metaReordered, 3);
    assert.equal(client.stats().bulkCalls, 3);

    assert.equal(clearKvCheckpoints(dir), 1);
    assert.equal(existsSync(join(dir, 'kv-AUTH_STORAGE.json')), false);

    const third = await copyKv(client.source, client.target, 'AUTH_STORAGE', client.srcNs, client.dstNs,
      Date.now() + 60_000, dir, async () => {});
    assert.equal(third, 3);
    assert.equal(client.stats().bulkCalls, 4);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a fresh source keeps the recorded account for the snapshot checks and refuses every call to it', async () => {
  const {freshSource} = await import('./state.ts');
  const dir = temp('fresh');
  try {
    assert.throws(() => freshSource(dir), /recorded/);
    writeFileSync(join(dir, 'source.json'), JSON.stringify({version: 1, account: source, tokenId: 'tok-1', recordedAt: ''}));
    const fresh = freshSource(dir);
    assert.equal(fresh.account, source);
    assert.equal(fresh.client.id, source);
    await assert.rejects(fresh.client.get(fresh.client.account + '/workers/scripts'), /Fresh mode/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
