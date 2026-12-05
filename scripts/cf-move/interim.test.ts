import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import { phases, runCutover } from './cutover.ts';
import type { Dashboard, Item } from './discovery.ts';
import { interimComment, prepareDns } from './dns.ts';
import { applyInterim, deployPhase, envOfHost, interimHosts, interimPath, removeInterim, removeInterimBeforeDeploy } from './interim.ts';
import { zones } from './inventory.ts';

const src = '1'.repeat(32);
const dst = '2'.repeat(32);
const temp = () => mkdtempSync(join(tmpdir(), 'cf-move-interim-'));
const respond = (result: unknown, status = 200) => Response.json({success: status < 400, result, errors: status < 400 ? [] : [{code: 1456}]}, {status});

function snapshot(extra: Record<string, unknown> = {}): Dashboard {
  const results: Record<string, unknown> = {zones: zones.map(name => ({id: 'src-' + name, name, name_servers: ['a.ns.example', 'b.ns.example']}))};
  for (const zone of zones) Object.assign(results, {[zone + '/dns']: [], [zone + '/rulesets']: [], [zone + '/pageRules']: [], [zone + '/customHostnames']: []});
  return {collectedAt: '', sourceAccount: src, issues: [], results: {...results, ...extra}} as Dashboard;
}

/** A target account holding the six zones and whatever DNS records the test puts in. */
function targetAccount(status = 'active', fallbackStatus = 200) {
  const records = new Map<string, Item[]>(zones.map(zone => [zone, []]));
  const calls: string[] = [];
  let next = 0;
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const {pathname, searchParams} = new URL(String(url));
    const method = request?.method ?? 'GET';
    const path = pathname.replace('/client/v4', '');
    if (path === '/zones') return respond(zones.map(name => ({id: 'dst-' + name, name, status, account: {id: dst}})));
    const [, , zoneId, kind, id] = path.split('/');
    const rows = records.get(zoneId.replace('dst-', ''))!;
    if (kind === 'custom_hostnames') {
      calls.push(method + ' fallback ' + zoneId);
      return fallbackStatus === 200 ? respond({origin: 'origin.alummahnow.org'}) : respond(null, fallbackStatus);
    }
    assert.equal(kind, 'dns_records');
    if (method === 'GET') {
      const name = searchParams.get('name');
      return respond(rows.filter(row => !name || row.name === name));
    }
    if (method === 'DELETE') {
      const index = rows.findIndex(row => row.id === id);
      calls.push('DELETE ' + (rows[index]?.name ?? 'missing'));
      if (index < 0) return respond(null, 404);
      rows.splice(index, 1);
      return respond({id});
    }
    const row = {...JSON.parse(String(request?.body)), id: 'rec' + ++next};
    calls.push(`POST ${row.type} ${row.name}`);
    rows.push(row);
    return respond(row);
  }, async () => {});
  return {cf, records, calls};
}

const proxied = (id: string, name: string, type = 'AAAA', content = '100::') => ({id, type, name, content, proxied: true, ttl: 1});
const edge = async () => ({A: ['104.21.0.1', '172.67.0.1'], AAAA: ['2606:4700::1']});

test('interim hostnames are the proxied source addresses, and QA and stage hosts are told apart by label', () => {
  const data = snapshot({'alummahnow.net/dns': [
    proxied('r1', 'status.alummahnow.net'), proxied('r2', 'videos.api.qa.alummahnow.net'),
    {id: 'r3', type: 'MX', name: 'alummahnow.net', content: 'mail.example', proxied: false},
    {id: 'r4', type: 'CNAME', name: 'dkim._domainkey.alummahnow.net', content: 'x.example', proxied: false},
  ], 'alummahnow.org/dns': [proxied('r5', '*.stage.alummahnow.org')]});
  assert.deepEqual(interimHosts(data).map(host => host.name), ['status.alummahnow.net', 'videos.api.qa.alummahnow.net', '*.stage.alummahnow.org']);
  assert.deepEqual(['status.alummahnow.net', 'videos.api.qa.alummahnow.net', '*.stage.alummahnow.org', 'qa.alummahnow.link'].map(envOfHost),
    ['prod', 'qa', 'stage', 'qa']);
});

test('the status test creates only DNS-only A and AAAA records at the source edge, records each id and repeats as a no-op', async () => {
  const directory = temp();
  const {cf, records, calls} = targetAccount();
  const data = snapshot({'alummahnow.net/dns': [proxied('r1', 'status.alummahnow.net'), proxied('r2', 'www.alummahnow.net')]});
  for (let run = 0; run < 2; run++) await applyInterim(cf, data, directory, edge, {only: ['status.alummahnow.net'], log: () => {}});
  const made = records.get('alummahnow.net')!;
  assert.deepEqual(made.map(row => [row.type, row.name, row.content, row.ttl, row.proxied, row.comment]), [
    ['A', 'status.alummahnow.net', '104.21.0.1', 60, false, interimComment],
    ['A', 'status.alummahnow.net', '172.67.0.1', 60, false, interimComment],
    ['AAAA', 'status.alummahnow.net', '2606:4700::1', 60, false, interimComment],
  ]);
  assert.equal(calls.filter(call => call.startsWith('POST')).length, 3);
  const state = JSON.parse(readFileSync(interimPath(directory), 'utf8'));
  assert.deepEqual(state.records.map((row: Item) => [row.id, row.env, row.zoneId]), made.map(row => [row.id, 'prod', 'dst-alummahnow.net']));
  await assert.rejects(applyInterim(cf, data, directory, edge, {only: ['evil.example'], log: () => {}}), /not a proxied source hostname/);
});

test('a placeholder is set aside and restored on removal; a real origin and an unanswered hostname are left alone', async () => {
  const directory = temp();
  const {cf, records} = targetAccount();
  records.get('alummahnow.org')!.push({...proxied('p1', 'sites.alummahnow.org'), comment: 'route placeholder'});
  records.get('alummahnow.net')!.push(proxied('c1', 'cdn.alummahnow.net', 'CNAME', 'pull.example'));
  const data = snapshot({
    'alummahnow.net/dns': [proxied('r1', 'cdn.alummahnow.net', 'CNAME', 'pull.example'), proxied('r2', 'gone.alummahnow.net'), proxied('r3', 'www.qa.alummahnow.net')],
    'alummahnow.org/dns': [proxied('r4', 'sites.alummahnow.org')],
  });
  const resolve = async (_zone: string, name: string) => {
    if (name === 'gone.alummahnow.net') throw new Error('refused');
    return edge();
  };
  await applyInterim(cf, data, directory, resolve, {log: () => {}});
  assert.deepEqual(records.get('alummahnow.net')!.map(row => `${row.type} ${row.name}`).sort(),
    ['A www.qa.alummahnow.net', 'A www.qa.alummahnow.net', 'AAAA www.qa.alummahnow.net', 'CNAME cdn.alummahnow.net']);
  assert.ok(records.get('alummahnow.org')!.every(row => row.comment === interimComment && row.proxied === false));
  // QA goes first: production's interim records stay until production deploys.
  assert.deepEqual(await removeInterim(cf, directory, ['qa'], () => {}), {deleted: 3, restored: 0});
  assert.equal(records.get('alummahnow.org')!.length, 3);
  assert.deepEqual(await removeInterim(cf, directory, ['prod'], () => {}), {deleted: 3, restored: 1});
  assert.deepEqual(records.get('alummahnow.org')!.map(row => [row.type, row.content, row.proxied, row.comment]), [['AAAA', '100::', true, 'route placeholder']]);
  assert.deepEqual(await removeInterim(cf, directory, undefined, () => {}), {deleted: 0, restored: 0});
  assert.deepEqual(JSON.parse(readFileSync(interimPath(directory), 'utf8')), {version: 1, records: [], displaced: []});
});

test('the cutover deletes each environment\'s interim records before the phase that deploys it, and a failed removal stops that phase', async () => {
  const events: string[] = [];
  const tasks = Object.fromEntries(phases.map(phase => [phase, async () => void events.push(phase)])) as Record<typeof phases[number], () => Promise<void>>;
  let fail = false;
  const wrapped = removeInterimBeforeDeploy(tasks, async selected => {
    if (fail && selected === 'prod') throw new Error('delete refused');
    events.push('remove ' + selected);
  });
  assert.equal(await runCutover(temp(), 'identity', wrapped), 'completed');
  for (const selected of ['qa', 'stage', 'prod'] as const) {
    assert.equal(events.indexOf('remove ' + selected) + 1, events.indexOf(deployPhase[selected]), selected);
  }
  // Nothing is removed while the source still has to answer the freeze and copy checks.
  assert.ok(events.indexOf('remove qa') > events.indexOf('registrar'));
  assert.ok(events.indexOf('remove prod') > events.indexOf('stage-deploy-e2e'));
  events.length = 0;
  fail = true;
  await assert.rejects(runCutover(temp(), 'identity', wrapped), /delete refused/);
  assert.equal(events.includes('production-release'), false);
  assert.equal(events.at(-1), 'stage-deploy-e2e');
});

test('dns-prepare reuses active zones, skips hostnames under interim records and tolerates a refused SaaS fallback only when unused', async () => {
  const review = {skipRecords: [], skipRulesets: [], skipPageRules: [], allowPlaceholderRecords: ['r1']};
  const data = snapshot({
    'alummahnow.org/dns': [proxied('r1', 'sites.alummahnow.org'), {id: 'r2', type: 'TXT', name: 'alummahnow.org', content: 'v=spf1 -all', proxied: false, ttl: 1}],
    'alummahnow.org/fallbackOrigin': {origin: 'origin.alummahnow.org'},
  });
  const {cf, records, calls} = targetAccount('active', 401);
  records.get('alummahnow.org')!.push({id: 'i1', type: 'A', name: 'sites.alummahnow.org', content: '104.21.0.1', proxied: false, ttl: 60, comment: interimComment});
  const lines: string[] = [];
  const map = await prepareDns(cf, [data], review, line => void lines.push(line));
  assert.equal(map['src-alummahnow.org'].id, 'dst-alummahnow.org');
  assert.deepEqual(calls.filter(call => call.startsWith('POST')), ['POST TXT alummahnow.org']);
  assert.ok(lines.some(line => /alummahnow\.org: SaaS fallback origin not copied/.test(line)));
  // With custom hostnames in the source zone the fallback origin is needed, so the refusal fails the step.
  (data.results as Record<string, unknown>)['alummahnow.org/customHostnames'] = [{hostname: 'site.example'}];
  await assert.rejects(prepareDns(cf, [data], review, () => {}), /fallback_origin failed \(HTTP 401/);
  await assert.rejects(prepareDns(targetAccount('moved').cf, [snapshot()], review, () => {}), /neither pending nor active: alummahnow\.net/);
});
