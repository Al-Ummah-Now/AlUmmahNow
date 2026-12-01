import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cloudflare } from './cloudflare.ts';
import { assertBridgeDrained, attachArgs, BRIDGE_MIN_AGE_MS, bridgePath, closeBridge, openBridge, probeBridge, pulledBody } from './bridge.ts';
// @ts-expect-error The Worker module is plain JavaScript.
import worker from './bridge-worker.mjs';

type Batch = {queue: string; messages: ReturnType<typeof message>[]; retryAll?: (options?: unknown) => void};
/** Runs the Worker's queue handler with `post` standing in for the global fetch. */
async function forward(batch: Batch, env: Record<string, string>, post: typeof fetch) {
  const real = globalThis.fetch;
  globalThis.fetch = post;
  try {
    return await (worker as {queue(batch: Batch, env: Record<string, string>): Promise<{sent: number; retried: number}>}).queue(batch, env);
  } finally {
    globalThis.fetch = real;
  }
}

const src = 'a'.repeat(32);
const dst = 'b'.repeat(32);
const targetQueue = 'c'.repeat(32);
const ok = (result: unknown) => Response.json({success: true, errors: [], result});

function message(body: unknown) {
  const state = {acked: false, retried: undefined as undefined | {delaySeconds?: number}};
  return {state, body, ack: () => void (state.acked = true), retry: (options?: {delaySeconds?: number}) => void (state.retried = options ?? {})};
}

test('bridge Worker forwards each message unchanged and acknowledges it only after the target accepted it', async () => {
  const sent: unknown[] = [];
  let fail = false;
  const post = (async (url: string, init: RequestInit) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${dst}/queues/${targetQueue}/messages/batch`);
    assert.equal((init.headers as Record<string, string>).authorization, 'Bearer tok');
    sent.push(JSON.parse(String(init.body)));
    return fail ? Response.json({success: false}, {status: 500}) : Response.json({success: true});
  }) as never;
  const env = {TARGET_ACCOUNT: dst, TARGET_TOKEN: 'tok', BRIDGE_MAP: JSON.stringify({'audit-events': targetQueue})};
  const messages = [message({type: 'erase', userId: 'u1'}), message('text'), message(new Uint8Array([104, 105]).buffer)];
  const result = await forward({queue: 'audit-events', messages, retryAll: () => assert.fail('no retryAll')}, env, post);
  assert.deepEqual(result, {sent: 3, retried: 0});
  assert.deepEqual(sent, [{messages: [
    {body: {type: 'erase', userId: 'u1'}, content_type: 'json'}, {body: 'text', content_type: 'json'}, {body: 'aGk=', content_type: 'bytes'},
  ]}]);
  assert.ok(messages.every(m => m.state.acked && !m.state.retried));

  fail = true;
  const failed = [message({n: 1})];
  assert.deepEqual(await forward({queue: 'audit-events', messages: failed}, env, post), {sent: 0, retried: 1});
  assert.deepEqual(failed[0].state, {acked: false, retried: {delaySeconds: 60}});

  // A network error is a failure too, never an ack.
  const thrown = [message({n: 2})];
  await forward({queue: 'audit-events', messages: thrown}, env, (async () => { throw new Error('down'); }) as never);
  assert.equal(thrown[0].state.acked, false);
});

test('bridge Worker keeps messages of an unmapped queue and splits batches under the REST limits', async () => {
  let retried: unknown;
  const result = await forward({queue: 'unknown', messages: [message(1)], retryAll: options => void (retried = options)},
    {TARGET_ACCOUNT: dst, TARGET_TOKEN: 'tok', BRIDGE_MAP: '{}'}, (async () => assert.fail('nothing is sent')) as never);
  assert.deepEqual(result, {sent: 0, retried: 1});
  assert.deepEqual(retried, {delaySeconds: 300});
  const sizes = async (bodies: unknown[]) => {
    const groups: number[] = [];
    await forward({queue: 'q', messages: bodies.map(message)}, {TARGET_ACCOUNT: dst, TARGET_TOKEN: 'tok', BRIDGE_MAP: JSON.stringify({q: targetQueue})},
      (async (_url: string, init: RequestInit) => {
        groups.push(JSON.parse(String(init.body)).messages.length);
        return Response.json({success: true});
      }) as never);
    return groups;
  };
  assert.deepEqual(await sizes(Array(3).fill('x'.repeat(90 * 1024))), [2, 1]);
  assert.deepEqual(await sizes(Array(250).fill({})), [100, 100, 50]);
  const source = readFileSync(new URL('./bridge-worker.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^export (?!default)/m, 'a Workers module exports only its handler');
  assert.doesNotMatch(source, /console\.|redirect:\s*'error'/, 'no logging; the Workers runtime rejects redirect: error');
});

test('pulled JSON bodies are decoded from base64', () => {
  assert.deepEqual(pulledBody(Buffer.from(JSON.stringify({n: 1, text: 'نص'})).toString('base64')), {n: 1, text: 'نص'});
  assert.deepEqual(pulledBody({n: 2}), {n: 2});
});

/** Source and target accounts: queues with consumers, token minting and the pull API of the target probe queue. */
function cloud() {
  const state = {
    consumers: new Map<string, {consumer_id: string; script_name?: string; type: string; dead_letter_queue?: string}[]>([
      ['q-audit', [{consumer_id: 'old-1', script_name: 'audit-consumer', type: 'worker', dead_letter_queue: 'audit-events-dlq'}]],
    ]),
    queues: new Map<string, string>([[src + ':audit-events', 'q-audit']]),
    paused: new Map<string, boolean>([['q-audit', true]]),
    backlog: new Map<string, number>(),
    deleted: [] as string[], revoked: [] as string[], scripts: new Set<string>(), minted: 0,
    pushed: [] as unknown[], pending: [] as {body: string; lease_id: string}[], acked: [] as string[],
  };
  const request = (account: string) => (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/client/v4/accounts/' + account, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/tokens/permission_groups') return ok([{id: 'g-queues', name: 'Queues Write', scopes: ['com.cloudflare.api.account']}]);
    if (path === '/tokens' && method === 'POST') return ok({id: 'tok-' + ++state.minted, value: 'value-' + state.minted});
    if (path === '/tokens/verify') return ok({id: 'tok-' + state.minted, status: 'active'});
    if (path.startsWith('/tokens/') && method === 'GET') {
      return ok({policies: [{effect: 'allow', resources: {['com.cloudflare.api.account.' + account]: '*'}, permission_groups: [{id: 'g-queues'}]}],
        expires_on: new Date(Date.now() + 3600_000).toISOString()});
    }
    if (path.startsWith('/tokens/') && method === 'DELETE') {
      state.revoked.push(path.slice(8));
      return ok({});
    }
    if (path === '/queues' && method === 'GET') {
      return ok([...state.queues].filter(([key]) => key.startsWith(account + ':')).map(([key, id]) => ({queue_name: key.split(':')[1], queue_id: id})));
    }
    if (path === '/queues' && method === 'POST') {
      const id = (account === src ? 's-' : 't-') + body.queue_name;
      state.queues.set(account + ':' + body.queue_name, id);
      return ok({queue_id: id});
    }
    let match = /^\/queues\/([^/]+)\/consumers$/.exec(path);
    if (match) return ok(state.consumers.get(match[1]) ?? []);
    match = /^\/queues\/([^/]+)\/consumers\/([^/]+)$/.exec(path);
    if (match && method === 'DELETE') {
      state.consumers.set(match[1], (state.consumers.get(match[1]) ?? []).filter(row => row.consumer_id !== match![2]));
      state.deleted.push('consumer ' + match[2]);
      return ok({});
    }
    match = /^\/queues\/([^/]+)\/metrics$/.exec(path);
    if (match) return ok({backlog_count: state.backlog.get(match[1]) ?? 0});
    match = /^\/queues\/([^/]+)\/messages\/batch$/.exec(path);
    if (match) {
      state.pushed.push(body);
      // Only the target probe queue is pulled; a message on a source queue waits for its consumer.
      if (account === dst) for (const [index, item] of (body.messages as {body: unknown}[]).entries()) {
        state.pending.push({body: Buffer.from(JSON.stringify(item.body)).toString('base64'), lease_id: 'lease-' + state.pending.length + '-' + index});
      }
      return ok({});
    }
    if (path.endsWith('/messages/pull')) return ok({messages: state.pending.splice(0, 2)});
    if (path.endsWith('/messages/ack')) {
      state.acked.push(...body.acks.map((ack: {lease_id: string}) => ack.lease_id));
      return ok({});
    }
    match = /^\/queues\/([^/]+)$/.exec(path);
    if (match && method === 'PATCH') {
      state.paused.set(match[1], body.settings.delivery_paused);
      return ok({});
    }
    if (match && method === 'DELETE') {
      for (const [key, id] of state.queues) if (id === match[1]) state.queues.delete(key);
      state.deleted.push('queue ' + match[1]);
      return ok({});
    }
    match = /^\/workers\/scripts\/([^/]+)$/.exec(path);
    if (match && method === 'DELETE') {
      assert.equal(url.searchParams.get('force'), 'true');
      state.scripts.delete(match[1]);
      state.deleted.push('script ' + match[1]);
      return ok({});
    }
    throw new Error('unexpected ' + method + ' ' + path);
  }) as typeof fetch;
  const source = new Cloudflare(src, 'source-fixture', request(src), async () => {});
  const target = new Cloudflare(dst, 'target-fixture', request(dst), async () => {});
  const wrangled: string[][] = [];
  const wrangler = (side: string, args: string[]) => {
    wrangled.push([side, ...args.map(arg => arg.startsWith('/') ? '<file>' : arg)]);
    if (args[0] === 'deploy') {
      const config = JSON.parse(readFileSync(args[2], 'utf8'));
      assert.equal(config.workers_dev, false, 'the bridge has no public URL');
      state.scripts.add(config.name);
    }
    if (args[0] === 'secret') assert.deepEqual(Object.keys(JSON.parse(readFileSync(args[2], 'utf8'))), ['TARGET_TOKEN']);
    if (args[1] === 'consumer' && args[2] === 'add') {
      const queue = [...state.queues].find(([key]) => key === src + ':' + args[3])![1];
      state.consumers.set(queue, [...state.consumers.get(queue) ?? [], {consumer_id: 'bridge-' + queue, script_name: args[4], type: 'worker'}]);
    }
    if (args[1] === 'consumer' && args[2] === 'http') {
      const queue = [...state.queues].find(([key]) => key === dst + ':' + args[4])![1];
      state.consumers.set(queue, [{consumer_id: 'pull-' + queue, type: 'http_pull'}]);
    }
  };
  return {state, source, target, wrangler, wrangled};
}

test('openBridge replaces the source consumer, keeps its dead-letter queue, resumes delivery and records it; reruns are no-ops', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-bridge-'));
  try {
    const {state, source, target, wrangler, wrangled} = cloud();
    const masked: string[] = [];
    const deps = {source, target, wrangler, mask: (value: string) => void masked.push(value), log: () => {}};
    const queues = [{name: 'audit-events', sourceId: 'q-audit', targetId: targetQueue}];
    await openBridge(deps, directory, 'prod', queues, {run: 'r1'});
    assert.deepEqual(state.deleted, ['consumer old-1']);
    assert.deepEqual(wrangled.find(args => args[2] === 'consumer'), ['source', ...attachArgs('audit-events', 'al-ummah-now-cf-move-bridge-prod', 'audit-events-dlq')]);
    assert.equal(state.paused.get('q-audit'), false);
    assert.deepEqual(masked, ['value-1']);
    const record = JSON.parse(readFileSync(bridgePath(directory, 'prod'), 'utf8'));
    assert.equal(record.tokenId, 'tok-1');
    assert.deepEqual(record.queues[0].previous, {consumerId: 'old-1', script: 'audit-consumer', type: 'worker', dlq: 'audit-events-dlq'});
    assert.ok(!JSON.stringify(record).includes('value-1'), 'the token value is never written to state');

    // A resumed cutover: the bridge is already attached, a fresh token replaces the old one.
    await openBridge(deps, directory, 'prod', queues, {run: 'r2'});
    assert.equal(wrangled.filter(args => args[2] === 'consumer').length, 1);
    assert.deepEqual(state.revoked, ['tok-1']);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('retire waits for the bridge: 13 h and every bridged queue empty, then the bridge is removed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-bridge-'));
  try {
    const {state, source, target, wrangler} = cloud();
    await assert.rejects(assertBridgeDrained(source, directory, 'prod'), /No cutover bridge is recorded/);
    const deps = {source, target, wrangler, mask: () => {}, log: () => {}};
    await openBridge(deps, directory, 'prod', [{name: 'audit-events', sourceId: 'q-audit', targetId: targetQueue}], {run: 'r1'});
    const opened = Date.parse(JSON.parse(readFileSync(bridgePath(directory, 'prod'), 'utf8')).opened);
    await assert.rejects(assertBridgeDrained(source, directory, 'prod', opened + BRIDGE_MIN_AGE_MS - 1), /under 13 h/);
    state.backlog.set('q-audit', 4);
    await assert.rejects(assertBridgeDrained(source, directory, 'prod', opened + BRIDGE_MIN_AGE_MS), /audit-events 4/);
    state.backlog.set('q-audit', 0);
    await assertBridgeDrained(source, directory, 'prod', opened + BRIDGE_MIN_AGE_MS);
    await closeBridge({source, target, log: () => {}}, directory, 'prod');
    assert.deepEqual(state.deleted.slice(1), ['consumer bridge-q-audit', 'script al-ummah-now-cf-move-bridge-prod']);
    assert.deepEqual(state.revoked, ['tok-1']);
    assert.ok(!existsSync(bridgePath(directory, 'prod')));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('the rehearsal probe sends three messages through a bridge on throwaway queues and removes everything after', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-bridge-'));
  try {
    const {state, source, target, wrangler} = cloud();
    // Stand-in for the deployed Worker: whatever reaches the source probe queue is forwarded as the Worker would.
    const push = source.write.bind(source);
    source.write = (async (method: 'POST', path: string, body?: {messages: {body: unknown}[]}) => {
      if (path.endsWith('/messages/batch') && path.includes('s-al-ummah-now-cf-move-probe-qa')) {
        const env = {TARGET_ACCOUNT: dst, TARGET_TOKEN: 'tok', BRIDGE_MAP: JSON.stringify({q: targetQueue})};
        await forward({queue: 'q', messages: body!.messages.map(m => message(m.body))}, env,
          (async (_url: string, init: RequestInit) => {
            await target.write('POST', target.account + '/queues/t-al-ummah-now-cf-move-probe-qa/messages/batch', JSON.parse(String(init.body)));
            return Response.json({success: true});
          }) as never);
        return {} as never;
      }
      return push(method, path, body);
    }) as never;
    const lines: string[] = [];
    await probeBridge({source, target, wrangler, mask: () => {}, log: line => lines.push(line)}, directory, 'qa', 'run-1', async () => {});
    assert.match(lines.at(-2) ?? lines.at(-1)!, /3 messages, one delayed 30 s, reached the target queue unchanged/);
    assert.equal(state.acked.length, 3);
    assert.ok(state.deleted.includes('script al-ummah-now-cf-move-bridge-probe-qa'));
    assert.ok(state.deleted.includes('queue s-al-ummah-now-cf-move-probe-qa') && state.deleted.includes('queue t-al-ummah-now-cf-move-probe-qa'));
    assert.deepEqual(state.revoked, ['tok-1']);
    assert.ok(!existsSync(bridgePath(directory, 'probe-qa')));

    // A probe whose messages never arrive fails, and still cleans up.
    const second = cloud();
    await assert.rejects(probeBridge({source: second.source, target: second.target, wrangler: second.wrangler, mask: () => {}, log: () => {}},
      directory, 'qa', 'run-2', async () => {}), /did not reach the target queue unchanged/);
    assert.ok(second.state.deleted.includes('script al-ummah-now-cf-move-bridge-probe-qa'));
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
