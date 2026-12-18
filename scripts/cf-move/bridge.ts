import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import { readJson, writeJson } from './files.ts';
import type { Environment } from './inventory.ts';
import type { Side } from './relay.ts';
import { hours, mintAccountToken, revokeToken } from './tokens.ts';

// The cutover bridge. At the cutover the source queues are paused with work in them, and part of it is delayed
// (admin jobs up to 12 h, push and caption retries, erasure steps): Cloudflare's backlog count leaves delayed
// messages out, so the freeze cannot wait for them, and some are the only record of their work (Auth audit events,
// erasure, push retries). After resume-target the bridge Worker becomes the consumer of every source work queue and
// sends each message, as it comes due, to the same queue in the target account. Retire refuses to run until every
// bridged queue is empty and the bridge has run longer than the longest delay. Duplicates are harmless: every
// consumer is idempotent (see requeue.ts).

const workerModule = fileURLToPath(new URL('./bridge-worker.mjs', import.meta.url));
/** The longest delay any producer sets (admin jobs, Queues' own 12 h limit) plus an hour. */
export const BRIDGE_MIN_AGE_MS = hours(13);
const queuesWrite = {pattern: /^Queues (Write|Edit)$/, label: 'Queues Write'};

export type BridgeQueue = {name: string; sourceId: string; targetId: string};
type Previous = {consumerId?: string; script?: string; type?: string; dlq?: string};
export type BridgeRecord = {
  env: string; script: string; account: string; targetAccount: string; opened: string; probe?: boolean;
  tokenId?: string; queues: (BridgeQueue & {previous?: Previous; attached?: boolean})[];
};
type Consumer = {consumer_id?: string; script?: string; script_name?: string; type?: string; dead_letter_queue?: string};
export type BridgeDeps = {
  source: Cloudflare; target: Cloudflare; wrangler: (side: Side, args: string[]) => void;
  mask: (value: string) => void; log: (line: string) => void;
};

export const bridgePath = (directory: string, env: string) => join(directory, 'bridge', env + '.json');
export const bridgeScript = (env: string) => 'al-ummah-now-cf-move-bridge-' + env;

async function consumers(cf: Cloudflare, queueId: string) {
  return cf.list<Consumer>(cf.account + '/queues/' + segment(queueId) + '/consumers');
}

/** Wrangler arguments that make the bridge the queue's consumer, keeping the queue's dead-letter queue. */
export function attachArgs(queue: string, script: string, dlq?: string) {
  return ['queues', 'consumer', 'add', queue, script, '--batch-size', '50', '--batch-timeout', '1',
    '--message-retries', '100', '--retry-delay-secs', '300', ...(dlq ? ['--dead-letter-queue', dlq] : [])];
}

/**
 * Deploys the bridge Worker in the source account and makes it the consumer of each queue, then resumes delivery.
 * Safe to run again: queues already attached are left as they are, and a fresh target token replaces the old one.
 */
export async function openBridge(deps: BridgeDeps, directory: string, env: string, queues: BridgeQueue[],
  options: {run: string; probe?: boolean; lifetimeMs?: number}) {
  const {source, target, wrangler, log} = deps;
  const path = bridgePath(directory, env);
  const script = bridgeScript(env);
  const previous = existsSync(path) ? readJson<BridgeRecord>(path) : undefined;
  if (previous && (previous.script !== script || previous.account !== source.id)) throw new Error('Another bridge is recorded for ' + env);
  const record: BridgeRecord = previous ?? {
    env, script, account: source.id, targetAccount: target.id, opened: new Date().toISOString(), probe: options.probe, queues: [],
  };
  for (const queue of queues) if (!record.queues.some(row => row.name === queue.name)) record.queues.push({...queue});
  mkdirSync(join(directory, 'bridge'), {recursive: true, mode: 0o700});
  writeJson(path, record);
  const oldToken = previous?.tokenId;
  const token = await mintAccountToken(target, {name: 'cf-move-bridge-' + env + '-' + options.run, groups: [queuesWrite],
    lifetimeMs: options.lifetimeMs ?? hours(24 * 7)}, id => {
    record.tokenId = id;
    writeJson(path, record);
  }, deps.mask);
  if (oldToken && oldToken !== token.id) await revokeToken(target, oldToken).catch(() => {});
  const work = mkdtempSync(join(tmpdir(), 'cf-move-bridge-'));
  try {
    const config = join(work, 'wrangler.json');
    writeFileSync(config, JSON.stringify({
      name: script, main: 'bridge-worker.mjs', compatibility_date: '2025-04-12', account_id: source.id,
      workers_dev: false, preview_urls: false, logpush: false, observability: {enabled: false},
      vars: {TARGET_ACCOUNT: target.id, BRIDGE_MAP: JSON.stringify(Object.fromEntries(record.queues.map(q => [q.name, q.targetId])))},
    }), {mode: 0o600});
    copyFileSync(workerModule, join(work, 'bridge-worker.mjs'));
    wrangler('source', ['deploy', '--config', config]);
    const bulk = join(work, 'secrets.json');
    try {
      writeFileSync(bulk, JSON.stringify({TARGET_TOKEN: token.value}), {mode: 0o600, flag: 'wx'});
      wrangler('source', ['secret', 'bulk', bulk, '--name', script, '--config', config]);
    } finally {
      rmSync(bulk, {force: true});
    }
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
  for (const queue of record.queues) {
    const current = await consumers(source, queue.sourceId);
    if (!current.some(row => (row.script_name ?? row.script) === script)) {
      const old = current[0];
      if (old) {
        queue.previous ??= {consumerId: old.consumer_id, script: old.script_name ?? old.script, type: old.type, dlq: old.dead_letter_queue};
        writeJson(path, record);
        await source.write('DELETE', source.account + '/queues/' + segment(queue.sourceId) + '/consumers/' + segment(String(old.consumer_id)));
      }
      wrangler('source', attachArgs(queue.name, script, queue.previous?.dlq));
    }
    await source.write('PATCH', source.account + '/queues/' + segment(queue.sourceId), {settings: {delivery_paused: false}});
    queue.attached = true;
    writeJson(path, record);
  }
  log(`Cutover bridge ${script} forwards ${record.queues.length} source queue(s) to the target account.`);
  return record;
}

/**
 * Checks the bridge has finished: it ran longer than the longest message delay and every bridged queue is empty.
 * Cloudflare's backlog count leaves delayed messages out, which is why the age matters as much as the count.
 */
export async function assertBridgeDrained(source: Cloudflare, directory: string, env: string, now = Date.now()) {
  const path = bridgePath(directory, env);
  if (!existsSync(path)) throw new Error('No cutover bridge is recorded for ' + env + '; retire would lose queued work');
  const record = readJson<BridgeRecord>(path);
  if (record.queues.some(queue => !queue.attached)) throw new Error('The cutover bridge is not attached to every queue for ' + env);
  const age = now - Date.parse(record.opened);
  if (!(age >= BRIDGE_MIN_AGE_MS)) throw new Error('The cutover bridge has run under 13 h for ' + env + '; delayed messages may still come due');
  const busy: string[] = [];
  for (const queue of record.queues) {
    const metrics = await source.optional<{backlog_count?: number}>(source.account + '/queues/' + segment(queue.sourceId) + '/metrics');
    if (metrics && metrics.backlog_count !== 0) busy.push(queue.name + ' ' + (metrics.backlog_count ?? 'unknown'));
  }
  if (busy.length) throw new Error('Source queues still hold work for the bridge: ' + busy.join(', '));
  return record;
}

/** Detaches and deletes the bridge Worker and revokes its target token. Queues already deleted are skipped. */
export async function closeBridge(deps: Pick<BridgeDeps, 'source' | 'target' | 'log'>, directory: string, env: string) {
  const {source, target, log} = deps;
  const path = bridgePath(directory, env);
  if (!existsSync(path)) return;
  const record = readJson<BridgeRecord>(path);
  if (record.account !== source.id) throw new Error('Bridge record belongs to another account');
  for (const queue of record.queues) {
    let rows: Consumer[];
    try {
      rows = await consumers(source, queue.sourceId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) continue;
      throw error;
    }
    for (const row of rows.filter(row => (row.script_name ?? row.script) === record.script)) {
      await source.write('DELETE', source.account + '/queues/' + segment(queue.sourceId) + '/consumers/' + segment(String(row.consumer_id)));
    }
  }
  try {
    await source.call('DELETE', source.account + '/workers/scripts/' + segment(record.script), undefined, {force: 'true'});
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  if (record.tokenId) await revokeToken(target, record.tokenId);
  rmSync(path, {force: true});
  log(`Closed cutover bridge ${record.script}.`);
}

/** Every bridge record left in state (cleanup backstop). */
export function bridgeRecords(directory: string) {
  const folder = join(directory, 'bridge');
  return existsSync(folder) ? readdirSync(folder).filter(name => /^[a-z-]+\.json$/.test(name)).map(name => name.slice(0, -5)) : [];
}

const probeName = (env: string) => 'al-ummah-now-cf-move-probe-' + env;

async function ensureQueue(cf: Cloudflare, name: string) {
  const found = (await cf.list<{queue_name: string; queue_id: string}>(cf.account + '/queues', {per_page: 100}))
    .find(row => row.queue_name === name);
  if (found) return found.queue_id;
  const created = await cf.write<{queue_id: string}>('POST', cf.account + '/queues', {queue_name: name});
  return created.queue_id;
}

async function deleteQueue(cf: Cloudflare, name: string) {
  const found = (await cf.list<{queue_name: string; queue_id: string}>(cf.account + '/queues', {per_page: 100}))
    .find(row => row.queue_name === name);
  if (found) await cf.write('DELETE', cf.account + '/queues/' + segment(found.queue_id));
}

/** A pulled message body: JSON messages arrive base64-encoded. */
export function pulledBody(body: unknown) {
  if (typeof body !== 'string') return body;
  for (const text of [Buffer.from(body, 'base64').toString('utf8'), body]) {
    try {
      return JSON.parse(text);
    } catch {
      // Try the next form.
    }
  }
  return body;
}

/**
 * Rehearsal check of the bridge itself, on a pair of throwaway queues (QA's own queues keep their consumers): a
 * bridge consumes the source probe queue, and three messages, one of them delayed, must reach the target probe queue
 * with the same bodies. Everything it creates is removed at the end, also on failure.
 */
export async function probeBridge(deps: BridgeDeps, directory: string, env: Environment, run: string, delay = sleep) {
  const {source, target, log} = deps;
  const name = probeName(env);
  const started = Date.now();
  try {
    const sourceId = await ensureQueue(source, name);
    const targetId = await ensureQueue(target, name);
    if (!(await consumers(target, targetId)).length) deps.wrangler('target', ['queues', 'consumer', 'http', 'add', name]);
    await openBridge(deps, directory, 'probe-' + env, [{name, sourceId, targetId}], {run, probe: true, lifetimeMs: hours(2)});
    const sent = [1, 2, 3].map(n => ({probe: run, n, text: n === 2 ? 'نص عربي "quoted"' : 'plain'}));
    await source.write('POST', source.account + '/queues/' + segment(sourceId) + '/messages/batch', {messages: [
      {body: sent[0], content_type: 'json'}, {body: sent[1], content_type: 'json'}, {body: sent[2], content_type: 'json', delay_seconds: 30},
    ]});
    const received = new Map<number, unknown>();
    for (let attempt = 0; attempt < 48 && received.size < sent.length; attempt++) {
      const pulled = await target.write<{messages?: {body?: unknown; lease_id?: string}[]}>('POST',
        target.account + '/queues/' + segment(targetId) + '/messages/pull', {batch_size: 10, visibility_timeout_ms: 60_000});
      const leases: {lease_id: string}[] = [];
      for (const message of pulled?.messages ?? []) {
        const body = pulledBody(message.body) as {probe?: string; n?: number};
        if (body?.probe === run && typeof body.n === 'number') received.set(body.n, body);
        if (message.lease_id) leases.push({lease_id: message.lease_id});
      }
      if (leases.length) await target.write('POST', target.account + '/queues/' + segment(targetId) + '/messages/ack', {acks: leases});
      if (received.size < sent.length) await delay(10_000);
    }
    for (const body of sent) {
      if (JSON.stringify(received.get(body.n)) !== JSON.stringify(body)) {
        throw new Error(`Bridge probe: message ${body.n} did not reach the target queue unchanged (${received.size} of ${sent.length} arrived)`);
      }
    }
    log(`Bridge probe: ${sent.length} messages, one delayed 30 s, reached the target queue unchanged in ${Math.round((Date.now() - started) / 1000)} s.`);
  } finally {
    await cleanupProbe(deps, directory, env);
  }
}

export async function cleanupProbe(deps: Pick<BridgeDeps, 'source' | 'target' | 'log'>, directory: string, env: string) {
  const problems: string[] = [];
  for (const work of [
    () => closeBridge(deps, directory, 'probe-' + env),
    () => deleteQueue(deps.source, probeName(env)),
    () => deleteQueue(deps.target, probeName(env)),
  ]) {
    try {
      await work();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : 'failed');
    }
  }
  if (problems.length) throw new Error('Bridge probe cleanup incomplete: ' + problems.join('; '));
}
