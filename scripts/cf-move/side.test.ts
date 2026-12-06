import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Cloudflare } from './cloudflare.ts';
import type { R2Access } from './copy.ts';
import type { S3Object } from './s3.ts';
import { backgroundSelect, compareAccess, copyShard, ensureQueues, probeQueue, shardOf, sourceQueues } from './side.ts';

const object = (key: string, lastModified = '2026-12-01T00:00:00.000Z'): S3Object => ({key, size: 1, lastModified, etag: 'a'.repeat(32)});
const account = (digit: string) => new Cloudflare(digit.repeat(32), 'test', async () => Response.json({success: true, result: {}}));

test('every key belongs to exactly one shard, and the shards share the keys evenly', () => {
  const keys = Array.from({length: 8000}, (_, index) => `videos/${index}/1080p/segment-${index % 7}.m4s`);
  const counts = new Array<number>(16).fill(0);
  for (const key of keys) counts[shardOf(key, 16)]++;
  assert.equal(counts.reduce((sum, count) => sum + count, 0), keys.length);
  assert.ok(Math.min(...counts) > 400 && Math.max(...counts) < 600, counts.join(' '));
  assert.equal(shardOf(keys[0], 16), shardOf(keys[0], 16));
  for (const key of keys.slice(0, 50)) {
    assert.equal(Array.from({length: 16}, (_, shard) => backgroundSelect(16, shard)(object(key), undefined)).filter(Boolean).length, 1);
  }
});

test('a background copy takes missing keys only and never overwrites what the target wrote', () => {
  const key = 'videos/1/master.m3u8';
  const shard = shardOf(key, 4);
  const missingOnly = backgroundSelect(4, shard);
  assert.equal(missingOnly(object(key), undefined), true);
  assert.equal(missingOnly(object(key), object(key, '2026-11-30T20:00:00.000Z')), false, 'an existing key is never replaced');
  assert.equal(backgroundSelect(4, (shard + 1) % 4)(object(key), undefined), false, 'another shard owns the key');
  const freeze = Date.parse('2026-12-05T08:19:00.000Z');
  const repair = backgroundSelect(4, shard, freeze);
  assert.equal(repair(object(key), object(key, '2026-11-30T20:00:00.000Z')), true, 'an earlier copy of the move may be replaced');
  assert.equal(repair(object(key), object(key, '2026-12-05T14:00:00.000Z')), false, 'an object written after the freeze is the target\'s own');
});

test('a shard copy starts again after a stopped pass, releases its keys and refuses evidence buckets', async () => {
  let released = 0;
  const access = (async () => ({source: {accessKeyId: 's', secretAccessKey: 's'}, target: {accessKeyId: 't', secretAccessKey: 't'},
    notes: [], release: async () => void released++})) as unknown as (...args: unknown[]) => Promise<R2Access>;
  let passes = 0;
  const copy = (async (resource: {name: string}, _keys: unknown, accounts: {source: string; target: string}, _make: unknown,
    watch: {select?: unknown}) => {
    assert.equal(typeof watch.select, 'function');
    assert.notEqual(accounts.source, accounts.target);
    if (++passes === 1) throw new Error('R2 copy stalled');
    return {bucket: resource.name, objects: 10, sourceBytes: 10, present: 7, copied: 3, bytes: 3, vanished: 0, seconds: 1};
  }) as never;
  const result = await copyShard(account('1'), 'token', account('2'), {bucket: 'al-ummah-now-media', shards: 4, shard: 1}, copy, access as never);
  assert.equal(result.copied, 3);
  assert.equal(passes, 2);
  assert.equal(released, 1);
  await assert.rejects(copyShard(account('1'), 'token', account('2'), {bucket: 'al-ummah-now-csam-evidence', shards: 4, shard: 0}, copy, access as never), /Evidence buckets/);
  await assert.rejects(copyShard(account('1'), 'token', account('1'), {bucket: 'al-ummah-now-media', shards: 4, shard: 0}, copy, access as never), /same account/);
  await assert.rejects(copyShard(account('1'), 'token', account('2'), {bucket: 'al-ummah-now-media', shards: 4, shard: 4}, copy, access as never), /shard from 0/);
});

test('the source queue check reads only, and reports the queues whose name matches', async () => {
  const calls: string[] = [];
  const source = new Cloudflare('1'.repeat(32), 'test', async (url, init) => {
    calls.push(`${init?.method} ${new URL(String(url)).pathname.replace(/^.*\/queues/, '/queues')}`);
    if (String(url).includes('/metrics')) return Response.json({success: true, result: {backlog_count: 3}});
    return Response.json({success: true, result: [
      {queue_id: 'a'.repeat(32), queue_name: 'al-ummah-now-video-pull', consumers: [{}], settings: {delivery_paused: false}},
      {queue_id: 'b'.repeat(32), queue_name: 'al-ummah-now-video-pull-dlq', consumers: []},
      {queue_id: 'c'.repeat(32), queue_name: 'al-ummah-now-errors', consumers: [{}]},
    ], result_info: {page: 1, per_page: 100, total_pages: 1, count: 3, total_count: 3}});
  }, undefined, true);
  assert.equal(await sourceQueues(source, 'video-pull'), 2);
  assert.ok(calls.every(call => call.startsWith('GET ')), calls.join(', '));
  assert.equal(calls.filter(call => call.endsWith('/metrics')).length, 2);
});

test('missing target queues are created, and a refused name is told from an account that creates none', async () => {
  const queues = ['al-ummah-now-errors'];
  const calls: string[] = [];
  const target = new Cloudflare('2'.repeat(32), 'test', async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) as {queue_name: string} : undefined;
    calls.push(`${init?.method} ${body?.queue_name ?? ''}`.trim());
    if (init?.method === 'GET') {
      return Response.json({success: true, result: queues.map(queue_name => ({queue_id: 'a'.repeat(32), queue_name})),
        result_info: {page: 1, per_page: 100, total_pages: 1, count: queues.length, total_count: queues.length}});
    }
    if (init?.method === 'DELETE') return Response.json({success: true, result: null});
    if (body?.queue_name === 'refused') return Response.json({success: false, errors: [{code: 10013, message: 'An unknown error'}]}, {status: 500});
    if (body?.queue_name === 'made-anyway') {
      queues.push('made-anyway');
      return Response.json({success: false, errors: [{code: 10013, message: 'An unknown error'}]}, {status: 500});
    }
    queues.push(body!.queue_name);
    return Response.json({success: true, result: {queue_id: 'b'.repeat(32), queue_name: body!.queue_name}});
  });
  await ensureQueues(target, ['al-ummah-now-errors', 'al-ummah-now-video-pull', 'made-anyway'], async () => {});
  assert.deepEqual(calls.filter(call => call.startsWith('POST')), ['POST al-ummah-now-video-pull', 'POST made-anyway']);
  calls.length = 0;
  await assert.rejects(ensureQueues(target, ['refused'], async () => {}), /Queues not created: refused/);
  assert.equal(calls.filter(call => call === 'POST refused').length, 3);
  assert.ok(calls.includes('POST ' + probeQueue) && calls.includes('DELETE'), calls.join(', '));
  await assert.rejects(ensureQueues(target, ['Bad Name']), /lower-case/);
});

test('the Access comparison reads only, names the hostnames the target lacks and never prints a rule value', async () => {
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const calls: string[] = [];
  const account = (id: string, apps: unknown[] | null | 'off') => new Cloudflare(id.repeat(32), 'test', async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(String(init?.method));
    if (path.endsWith('/access/apps')) {
      if (apps === 'off') {
        return Response.json({success: false, errors: [{code: 9999,
          message: 'access.api.error.not_enabled: Access is not enabled. Ask owner@example.com to click Enable Access.'}]}, {status: 403});
      }
      return apps ? Response.json({success: true, result: apps}) : Response.json({success: false, errors: [{code: 10000}]}, {status: 403});
    }
    if (path.endsWith('/identity_providers')) return Response.json({success: true, result: [{id: 'idp1', type: 'onetimepin'}]});
    if (path.endsWith('/service_tokens')) return Response.json({success: true, result: []});
    return Response.json({success: true, result: {auth_domain: 'team.example'}});
  }, undefined, true);
  const admin = {type: 'self_hosted', name: 'Admin', domain: 'admin.alummahnow.net', session_duration: '24h', allowed_idps: ['idp1'],
    policies: [{decision: 'allow', include: [{email: {email: 'owner@example.com'}}, {email: {email: 'second@example.com'}}], require: [], exclude: []}]};
  process.stdout.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stdout.write;
  try {
    assert.deepEqual(await compareAccess(account('1', [admin, {type: 'self_hosted', name: 'Status', domain: 'status.alummahnow.net'}]),
      account('2', [{type: 'self_hosted', name: 'Status', self_hosted_domains: ['status.alummahnow.net']}])), ['admin.alummahnow.net']);
    assert.deepEqual(await compareAccess(account('1', []), account('2', [])), []);
    // An account without a Zero Trust organization has no application: that is an answer, not a failed read.
    assert.deepEqual(await compareAccess(account('1', 'off'), account('2', 'off')), []);
    assert.deepEqual(await compareAccess(account('1', [admin]), account('2', 'off')), ['admin.alummahnow.net']);
    await assert.rejects(compareAccess(account('1', null), account('2', [])), /cannot be compared/);
  } finally {
    process.stdout.write = write;
  }
  const output = written.join('');
  assert.match(output, /allow: include email×2; require none; exclude none/);
  assert.match(output, /not in the target: admin\.alummahnow\.net/);
  assert.match(output, /source: Access applications cannot be read/);
  assert.match(output, /target: Cloudflare Access is not enabled in this account/);
  assert.doesNotMatch(output, /@|owner|second/);
  assert.ok(calls.every(call => call === 'GET'), calls.join(','));
});

test('peek names the workers.dev subdomain and says when skew protection points at another account', async () => {
  const {workersSubdomain} = await import('./side.ts');
  const {PREVIEW_DOMAIN} = await import('../release/skew-config.ts');
  const answering = (subdomain?: string) => new Cloudflare('a'.repeat(32), 'test', async input => {
    assert.match(new URL(String(input)).pathname, /\/accounts\/a{32}\/workers\/subdomain$/);
    return Response.json({success: true, result: subdomain ? {subdomain} : {}});
  });
  assert.equal(await workersSubdomain(answering(PREVIEW_DOMAIN)), `${PREVIEW_DOMAIN}: matches CF_PREVIEW_DOMAIN`);
  assert.match(await workersSubdomain(answering('other-name')), /^other-name: CF_PREVIEW_DOMAIN is .+ another account$/);
  assert.match(await workersSubdomain(answering()), /^none:/);
});
