import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import type { Dashboard } from './discovery.ts';
import { afterFinalCopy, assertFresh, attachDomains, bootstrapWorkers, checkZones, goLivePhases, stub } from './go-live.ts';
import type { Inventory } from './inventory.ts';

const dst = '2'.repeat(32);
const respond = (result: unknown, status = 200) => Response.json({success: status < 400, result, errors: status < 400 ? [] : [{code: 10007}]}, {status});
const inventory = (names: string[]) => ({env: 'prod', workers: names.map(name => ({name}))}) as unknown as Inventory;

test('bootstrap creates only the Workers the target lacks, as stubs with no route and no binding', async () => {
  const existing = new Set(['videos']);
  const cf = new Cloudflare(dst, 'test', async url => {
    const name = new URL(String(url)).pathname.match(/\/workers\/scripts\/([^/]+)\/settings$/)?.[1];
    return name && existing.has(name) ? respond({}) : respond(null, 404);
  });
  const deployed: Record<string, unknown>[] = [];
  const lines: string[] = [];
  const missing = await bootstrapWorkers(cf, inventory(['videos', 'al-ummah-now-media', 'al-ummah-now-processor']), (side, args) => {
    assert.equal(side, 'target');
    assert.deepEqual(args.slice(0, 2), ['deploy', '--config']);
    const config = JSON.parse(readFileSync(args[2], 'utf8'));
    assert.match(readFileSync(join(dirname(args[2]), config.main), 'utf8'), /status: 503/);
    deployed.push(config);
  }, line => lines.push(line));
  assert.deepEqual(missing, ['al-ummah-now-media', 'al-ummah-now-processor']);
  assert.deepEqual(deployed.map(config => config.name), missing);
  for (const config of deployed) {
    assert.deepEqual(Object.keys(config).sort(), ['account_id', 'compatibility_date', 'main', 'name', 'observability', 'preview_urls', 'workers_dev']);
    assert.equal(config.account_id, dst);
    assert.equal(config.workers_dev, false);
  }
  assert.match(lines.at(-1)!, /2 Worker\(s\) created, 1 already in the target/);
});

test('the stub answers 503 with a bilingual page for a browser and JSON for every other client', async () => {
  const worker = (await import('data:text/javascript,' + encodeURIComponent(stub))).default as {fetch(request: Request): Response};
  const page = worker.fetch(new Request('https://alummahnow.net/', {headers: {accept: 'text/html,application/xhtml+xml'}}));
  assert.equal(page.status, 503);
  assert.equal(page.headers.get('retry-after'), '120');
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  const html = await page.text();
  assert.match(html, /back shortly/);
  assert.match(html, /<p lang="ar" dir="rtl">/);
  for (const accept of ['application/json', '*/*', undefined]) {
    const api = worker.fetch(new Request('https://videos.api.alummahnow.net/v1/feed', {headers: accept ? {accept} : {}}));
    assert.equal(api.status, 503);
    assert.equal(api.headers.get('retry-after'), '120');
    const body = await api.json() as Record<string, unknown>;
    assert.equal(body.code, 'maintenance');
    assert.ok(body.message && body.message_ar);
    // The freeze check reads `active` on hostnames that answer: a stub must never look like an application.
    assert.equal('active' in body, false);
  }
});

test('the stub config is removed after each deploy', async () => {
  const cf = new Cloudflare(dst, 'test', async () => respond(null, 404));
  const paths: string[] = [];
  await bootstrapWorkers(cf, inventory(['videos']), (_side, args) => void paths.push(args[2]), () => {});
  assert.equal(existsSync(paths[0]), false);
});

test('custom domains of the environment go to the same Worker in the target zone; repeat runs change nothing', async () => {
  const dashboard = {results: {workerDomains: [
    {hostname: 'videos.api.alummahnow.net', service: 'videos', zone_id: 'src-net'},
    {hostname: 'alummahnow.link', service: 'al-ummah-now-short-links', zone_id: 'src-link'},
    {hostname: 'videos.api.qa.alummahnow.net', service: 'videos-qa', zone_id: 'src-net'},
    // A production-looking hostname on a Worker outside this environment is not ours to attach.
    {hostname: 'preview.alummahnow.net', service: 'pr-1234-web', zone_id: 'src-net'},
  ]}} as unknown as Dashboard;
  const zoneMap = {'src-net': {name: 'alummahnow.net', id: 'dst-net'}, 'src-link': {name: 'alummahnow.link', id: 'dst-link'}};
  const held: {hostname: string; service: string}[] = [{hostname: 'alummahnow.link', service: 'al-ummah-now-short-links'}];
  const puts: unknown[] = [];
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const {pathname} = new URL(String(url));
    if (pathname.endsWith('/workers/domains') && request?.method === 'PUT') {
      const body = JSON.parse(String(request.body));
      puts.push(body);
      held.push(body);
      return respond(body);
    }
    if (pathname.endsWith('/workers/domains')) return respond(held);
    return respond({});
  });
  const workers = inventory(['videos', 'al-ummah-now-short-links']);
  assert.equal(await attachDomains(cf, workers, dashboard, zoneMap, () => {}), 1);
  assert.deepEqual(puts, [{hostname: 'videos.api.alummahnow.net', service: 'videos', environment: 'production', zone_id: 'dst-net'}]);
  assert.equal(await attachDomains(cf, workers, dashboard, zoneMap, () => {}), 0);
  held[0].service = 'someone-else';
  await assert.rejects(attachDomains(cf, workers, dashboard, zoneMap, () => {}), /alummahnow\.link is attached to another target Worker/);
});

test('a custom domain is not attached before its Worker exists or without a target zone', async () => {
  const dashboard = {results: {workerDomains: [{hostname: 'videos.api.alummahnow.net', service: 'videos', zone_id: 'src-net'}]}} as unknown as Dashboard;
  const cf = new Cloudflare(dst, 'test', async url => new URL(String(url)).pathname.endsWith('/workers/domains') ? respond([]) : respond(null, 404));
  await assert.rejects(attachDomains(cf, inventory(['videos']), dashboard, {'src-net': {name: 'alummahnow.net', id: 'dst-net'}}, () => {}),
    /videos does not exist in the target/);
  await assert.rejects(attachDomains(cf, inventory(['videos']), dashboard, {}, () => {}), /No target zone/);
});

test('a hostname in a zone that is not active yet is refused without stopping the others, and the step then fails', async () => {
  const dashboard = {results: {workerDomains: [
    {hostname: 'alummahnow.link', service: 'al-ummah-now-short-links', zone_id: 'src-link'},
    {hostname: 'videos.api.alummahnow.net', service: 'videos', zone_id: 'src-net'},
  ]}} as unknown as Dashboard;
  const zoneMap = {'src-net': {name: 'alummahnow.net', id: 'dst-net'}, 'src-link': {name: 'alummahnow.link', id: 'dst-link'}};
  const puts: string[] = [];
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const {pathname} = new URL(String(url));
    if (pathname.endsWith('/workers/domains') && request?.method === 'PUT') {
      const body = JSON.parse(String(request.body));
      puts.push(body.hostname);
      return body.zone_id === 'dst-link' ? respond(null, 400) : respond(body);
    }
    return pathname.endsWith('/workers/domains') ? respond([]) : respond({});
  });
  const lines: string[] = [];
  await assert.rejects(attachDomains(cf, inventory(['videos', 'al-ummah-now-short-links']), dashboard, zoneMap, line => lines.push(line)),
    /not attached yet: alummahnow\.link\./);
  assert.deepEqual(puts, ['alummahnow.link', 'videos.api.alummahnow.net']);
  assert.match(lines.at(-1)!, /1 attached, 0 already in place, 1 refused/);
});

test('a pending zone gets an activation check; an active one is left alone; a refused check is not fatal', async () => {
  const checks: string[] = [];
  const cf = new Cloudflare(dst, 'test', async (url, request) => {
    const {pathname} = new URL(String(url));
    if (request?.method === 'PUT') {
      checks.push(pathname);
      return pathname.includes('dst-org') ? respond(null, 429) : respond({id: 'x'});
    }
    return respond({status: pathname.endsWith('dst-net') ? 'active' : 'pending'});
  });
  const zoneMap = {a: {name: 'alummahnow.net', id: 'dst-net'}, b: {name: 'alummahnow.org', id: 'dst-org'}, c: {name: 'alummahnow.link', id: 'dst-link'}};
  const lines: string[] = [];
  assert.deepEqual(await checkZones(cf, zoneMap, line => lines.push(line)), ['alummahnow.org', 'alummahnow.link']);
  assert.deepEqual(checks.map(path => path.split('/zones/')[1]), ['dst-org/activation_check', 'dst-link/activation_check']);
  assert.match(lines[0], /alummahnow\.org is pending; activation check not accepted/);
  assert.match(lines[1], /alummahnow\.link is pending; activation check requested/);
  assert.match(lines[2], /1 active, 2 not yet active/);
});

test('phases that touch copied data or open writes need the final copy; the two before them do not', () => {
  assert.deepEqual(goLivePhases.filter(phase => !afterFinalCopy.includes(phase)), ['bootstrap-workers', 'attach-domains', 'recreate-hostnames', 'restore-workflows']);
});

test('fresh mode runs only target-side steps, for QA and stage only, and never bridges', () => {
  assertFresh('qa', 'provision', ['']);
  assertFresh('stage', 'go-live', ['bootstrap-workers', 'attach-domains', 'rotate-plain-secrets', 'enable-target-writes', 'resume-target']);
  assert.throws(() => assertFresh('prod', 'provision', ['']), /QA and stage only/);
  for (const step of ['inventory', 'secrets-relay', 'freeze/drain', 'data-copy', 'thaw', 'rehearsal', 'retire']) {
    assert.throws(() => assertFresh('qa', step, ['']), /old account/);
  }
  assert.throws(() => assertFresh('qa', 'go-live', ['resume-target', 'bridge-source-queues']), /no source queues/);
});
