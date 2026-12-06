import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import { actionsMask, copyBucket, formatBytes, perHour, r2Access, required } from './copy.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { ZoneMap } from './dns.ts';
import { readJson } from './files.ts';
import { attachDomains, bootstrapWorkers, checkZones } from './go-live.ts';
import { loadInterim } from './interim.ts';
import type { Inventory, Resource } from './inventory.ts';
import { wranglerRunner } from './relay.ts';
import type { S3, S3Object } from './s3.ts';
import { readState, stateBucket, stateClient } from './state.ts';
import { PREVIEW_DOMAIN } from '../release/skew-config.ts';
import { emptyEnv } from './empty.ts';
import { auditSecrets, storeTurnstile } from './credentials.ts';
import { aiReport, containerReport, costTables } from './containers.ts';

// Side jobs that run next to a long step of the move (the final copy holds the workflow's queue for hours). They use
// the target account only and never take the state lock or write the state, so they cannot disturb the running step.
//   peek   read-only: what the copy has reached (Super Slurper jobs, target buckets, D1 databases, Workers), and the
//          target's workers.dev subdomain against the one skew protection fetches old versions from.
//   stubs  creates the production Workers the target lacks as stubs and attaches their custom domains.
//   ensure-queues  target account: creates the named queues the target lacks and says what Cloudflare answers.
//   access read-only, both accounts: Access applications by hostname, and the hostnames the target lacks.
//   queues read-only, source account: backlog, consumers and paused state of the source queues whose name holds a
//          given text. For a queue that joined the configs after the inventory and so was never frozen or bridged.
//   copy   one shard of a bucket's keys from the source to the target, for a bucket the final copy deferred. Many
//          shards run at once on separate runners. It copies keys the target lacks and never overwrites.
//   empty  stage or QA only (empty.ts): empties the objects and rows of an allowlist of the env's user-data buckets and
//          databases, so the env starts fresh for the seed. A dry run (names and counts) unless confirmed.
//   audit-secrets  read-only (credentials.ts): checks the account-bound credentials in the shared Secrets Store from a
//          temporary probe Worker in the target, so no value reaches the runner. Fails when one is invalid.
//   costs  read-only, both accounts (containers.ts): al-ummah's container applications per day and hour, Workers AI
//          neurons per day and model, and our own cost tables (SELECTs only), to check the Costs page against them.
//   store-turnstile  copies the target Turnstile widget's secret into Secrets Store turnstile-secret after siteverify
//          from inside Cloudflare accepts it. A check only unless confirmed with "APPLY store turnstile-secret".
// Logs are public: names, counts, states and times only. No ids.

const log = (line: string) => void process.stdout.write(line + '\n');
const run = () => (process.env.GITHUB_RUN_ID ?? 'local') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1');
const gb = (bytes: number) => (bytes / 1e9).toFixed(2) + ' GB';

/** One line per section that fails: a peek must show everything it can read. */
async function section(title: string, work: () => Promise<void>) {
  log('');
  log('## ' + title);
  try {
    await work();
  } catch (error) {
    log('unreadable: ' + (error instanceof Error ? error.message : 'unknown failure'));
  }
}

/**
 * The target's workers.dev subdomain, against CF_PREVIEW_DOMAIN (scripts/release/skew-config.ts): skew protection
 * fetches an old version at <version>-<worker>.<subdomain>.workers.dev, so a mismatch sends open pages to the other
 * account. A name, not an id: it is public in the Worker configs.
 */
export async function workersSubdomain(target: Cloudflare) {
  const {subdomain} = await target.get<{subdomain?: string}>(target.account + '/workers/subdomain');
  if (!subdomain) return 'none: the account has no workers.dev subdomain';
  return subdomain === PREVIEW_DOMAIN
    ? `${subdomain}: matches CF_PREVIEW_DOMAIN`
    : `${subdomain}: CF_PREVIEW_DOMAIN is ${PREVIEW_DOMAIN}, so skew protection reads old versions from another account`;
}

export async function peek(target: Cloudflare, s3: S3, only?: string) {
  await section('State lock', async () => {
    const lock = await s3.get(stateBucket, 'lock.json');
    if (!lock) return log('free');
    const owner = JSON.parse(lock.body.toString('utf8')) as {step?: string; env?: string; acquiredAt?: string};
    log(`held by ${owner.step} ${owner.env} since ${owner.acquiredAt}`);
  });
  await section('workers.dev subdomain', async () => log(await workersSubdomain(target)));
  await section('Super Slurper jobs (newest first)', async () => {
    const path = target.account + '/slurper/jobs';
    // The list's paging parameters are undocumented: ask for more, and take the default page if that is refused.
    const jobs = await target.get<Item[]>(path, {limit: 50}).catch(() => target.get<Item[]>(path)) ?? [];
    const time = (job: Item, name: string) => String(job[name] ?? job[name.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase())] ?? '-');
    for (const job of jobs.sort((a, b) => time(b, 'createdAt').localeCompare(time(a, 'createdAt'))).slice(0, 40)) {
      const counts = await target.get<Item>(path + '/' + segment(String(job.id)) + '/progress').catch(() => undefined);
      log(`${(job.target as Item | undefined)?.bucket}: ${job.status}, created ${time(job, 'createdAt')}, finished ${time(job, 'finishedAt')}` +
        (counts ? `; ${counts.transferredObjects ?? 0} transferred, ${counts.skippedObjects ?? 0} skipped, ${counts.failedObjects ?? 0} failed of ${counts.objects ?? '?'}` : ''));
    }
    log(`${jobs.length} job(s) listed.`);
  });
  await section('Target R2 buckets', async () => {
    const listed = await target.get<{buckets?: Item[]}>(target.account + '/r2/buckets', {per_page: 1000});
    for (const bucket of listed?.buckets ?? []) {
      const name = String(bucket.name);
      if (name === stateBucket || (only && name !== only)) continue;
      try {
        const objects = await s3.list(name);
        const newest = objects.reduce((latest, object) => object.lastModified > latest ? object.lastModified : latest, '');
        log(`${name}: ${objects.length} objects, ${gb(objects.reduce((sum, object) => sum + object.size, 0))}, newest ${newest || '-'}`);
      } catch (error) {
        log(`${name}: unreadable (${error instanceof Error ? error.message : 'unknown failure'})`);
      }
    }
  });
  await section('Target D1 databases', async () => {
    for (const row of await target.list<Item>(target.account + '/d1/database', {per_page: 100})) {
      const details = await target.get<Item>(target.account + '/d1/database/' + segment(String(row.uuid)));
      log(`${row.name}: ${details?.num_tables ?? '?'} tables, ${details?.file_size ?? '?'} bytes`);
    }
  });
  await section('Target Workers', async () => {
    const scripts = await target.list<Item>(target.account + '/workers/scripts', {per_page: 100});
    log(`${scripts.length} script(s): ${scripts.map(script => script.id).sort().join(', ') || 'none'}`);
    const domains = await target.list<Item>(target.account + '/workers/domains', {per_page: 100});
    for (const domain of domains) log(`${domain.hostname} -> ${domain.service}`);
    log(`${domains.length} custom domain(s).`);
  });
}

/** Stub Workers and their custom domains, from a private copy of the state that is read without the lock and thrown away. */
export async function stubs(target: Cloudflare, token: string, s3: S3, env: 'prod') {
  const directory = mkdtempSync(join(tmpdir(), 'cf-move-side-'));
  try {
    log(`Read ${await readState(s3, directory)} state files (no lock, read-only).`);
    // Go-live deletes interim records under the state lock. This job cannot, so it refuses to attach over them.
    if (loadInterim(directory).records.some(record => record.env === env)) {
      throw new Error('Interim DNS records exist for ' + env + '. Run go-live bootstrap-workers instead: it removes them first.');
    }
    const entry = readJson<{inventory: Inventory; dashboard: Dashboard}>(join(directory, env, 'dashboard.private.json'));
    if (entry.inventory.env !== env || entry.dashboard.sourceAccount === target.id) throw new Error('The state snapshot is not the source snapshot of ' + env);
    const zoneMap = readJson<ZoneMap>(join(directory, 'zone-map.json'));
    const credentials = {account: target.id, token};
    await bootstrapWorkers(target, entry.inventory, wranglerRunner({source: credentials, target: credentials}), log);
    await checkZones(target, zoneMap, log);
    await attachDomains(target, entry.inventory, entry.dashboard, zoneMap, log);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

/** Cloudflare's backlog count leaves delayed messages out (bridge.ts): an empty backlog is not proof of an idle queue. */
export async function sourceQueues(source: Cloudflare, match: string) {
  const queues = (await source.list<Item>(source.account + '/queues', {per_page: 100}))
    .filter(queue => String(queue.queue_name).includes(match)).sort((a, b) => String(a.queue_name).localeCompare(String(b.queue_name)));
  for (const queue of queues) {
    const metrics = await source.optional<{backlog_count?: number; oldest_message_timestamp_ms?: number}>(
      source.account + '/queues/' + segment(String(queue.queue_id)) + '/metrics');
    const oldest = metrics?.oldest_message_timestamp_ms ? new Date(metrics.oldest_message_timestamp_ms).toISOString() : '-';
    const consumers = Array.isArray(queue.consumers) ? queue.consumers.length : queue.consumers_total_count ?? '?';
    log(`${queue.queue_name}: backlog ${metrics?.backlog_count ?? 'unreadable'}, oldest message ${oldest}, ${consumers} consumer(s), ` +
      `delivery ${(queue.settings as Item | undefined)?.delivery_paused ? 'paused' : 'running'}`);
  }
  log(`${queues.length} source queue(s) match "${match}".`);
  return queues.length;
}

type AccessSide = {apps: Item[]; idps: Item[]; tokens: number | null; team: string | null};

const ruleKinds = (rules: unknown) => {
  const kinds: Record<string, number> = {};
  for (const rule of Array.isArray(rules) ? rules as Item[] : []) for (const kind of Object.keys(rule)) kinds[kind] = (kinds[kind] ?? 0) + 1;
  return Object.entries(kinds).map(([kind, count]) => `${kind}×${count}`).join(' ') || 'none';
};
const appHosts = (app: Item) => [...new Set([app.domain, ...(Array.isArray(app.self_hosted_domains) ? app.self_hosted_domains : []),
  ...(Array.isArray(app.destinations) ? (app.destinations as Item[]).map(destination => destination.uri) : [])]
  .filter((host): host is string => typeof host === 'string' && host.length > 0))].sort();

/** One account's Access setup, or the reason it cannot be read. */
async function accessSide(account: Cloudflare, name: string): Promise<AccessSide | undefined> {
  const reason = (error: unknown) => error instanceof Error ? error.message.replaceAll(account.id, '<account>') : 'unknown failure';
  let apps: Item[];
  try {
    apps = await account.list<Item>(account.account + '/access/apps', {per_page: 50});
  } catch (error) {
    if (reason(error).includes('access.api.error.not_enabled')) {
      log(`${name}: Cloudflare Access is not enabled in this account (it has no Zero Trust organization), so no hostname is behind Access.`);
      return {apps: [], idps: [], tokens: 0, team: null};
    }
    log(`${name}: Access applications cannot be read: ${reason(error)}`);
    return undefined;
  }
  const idps = await account.list<Item>(account.account + '/access/identity_providers', {per_page: 50}).catch(() => [] as Item[]);
  const tokens = await account.list<Item>(account.account + '/access/service_tokens', {per_page: 50}).then(rows => rows.length, () => null);
  const organization = await account.optional<Item>(account.account + '/access/organizations').catch(() => undefined);
  return {apps, idps, tokens, team: typeof organization?.auth_domain === 'string' ? organization.auth_domain : null};
}

/**
 * Read-only comparison of Cloudflare Access between the two accounts. A hostname that sat behind an Access
 * application in the source is protected only by its own sign-in until the application exists in the target.
 * The public log gets hostnames, application types, policy decisions and the kinds of rules with their counts,
 * never a rule's value: an e-mail address or a domain in a policy is personal data.
 */
export async function compareAccess(source: Cloudflare, target: Cloudflare) {
  const describe = (name: string, side: AccessSide) => {
    const types = new Map(side.idps.map(idp => [String(idp.id), String(idp.type)]));
    log(`${name}: ${side.apps.length} Access application(s), ${side.idps.length} identity provider(s) ` +
      `(${[...new Set(types.values())].sort().join(', ') || 'none'}), ${side.tokens ?? 'unreadable'} service token(s), ` +
      `team domain ${side.team ? 'set' : 'not set'}.`);
    for (const app of side.apps) {
      const policies = Array.isArray(app.policies) ? app.policies as Item[] : [];
      const allowed = Array.isArray(app.allowed_idps) ? (app.allowed_idps as unknown[]).map(id => types.get(String(id)) ?? 'unknown') : [];
      log(`  ${app.type} "${app.name}": ${appHosts(app).join(', ') || 'no hostname'}; session ${app.session_duration ?? '-'}; ` +
        `identity providers ${allowed.length ? allowed.sort().join(', ') : 'all'}; ${policies.length} policy(ies)`);
      for (const policy of policies) {
        log(`    ${policy.decision}: include ${ruleKinds(policy.include)}; require ${ruleKinds(policy.require)}; exclude ${ruleKinds(policy.exclude)}`);
      }
    }
  };
  const [old, fresh] = [await accessSide(source, 'source'), await accessSide(target, 'target')];
  if (old) describe('source', old);
  if (fresh) describe('target', fresh);
  if (!old || !fresh) throw new Error('Access cannot be compared: one account does not let this token read it');
  const covered = new Set(fresh.apps.flatMap(appHosts));
  const missing = [...new Set(old.apps.flatMap(appHosts))].filter(host => !covered.has(host)).sort();
  log(missing.length
    ? `Hostnames behind Access in the source and not in the target: ${missing.join(', ')}`
    : 'Every hostname behind Access in the source is behind Access in the target.');
  return missing;
}

export const probeQueue = 'al-ummah-now-cf-move-probe-create';

/**
 * Creates the queues the target lacks (a queue that joined the configs after the inventory was never provisioned, and
 * the first deploy needs it). Says what Cloudflare answers for each name. When a name is refused it tries a throwaway
 * probe queue, which tells a refused name from an account that cannot create any queue, and deletes the probe.
 */
export async function ensureQueues(target: Cloudflare, names: string[], delay = sleep) {
  if (!names.length || names.some(name => !/^[a-z0-9-]{1,63}$/.test(name))) throw new Error('queue names: lower-case letters, digits and dashes');
  const path = target.account + '/queues';
  const list = () => target.list<Item>(path, {per_page: 100});
  const reason = (error: unknown) => error instanceof Error ? error.message.replaceAll(target.id, '<account>') : 'unknown failure';
  const existing = await list();
  log(`${existing.length} queue(s) in the target: ${existing.map(queue => String(queue.queue_name)).sort().join(', ')}`);
  const refused: string[] = [];
  for (const name of names) {
    if (existing.some(queue => queue.queue_name === name)) {
      log(`${name}: exists.`);
      continue;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await target.write('POST', path, {queue_name: name});
        log(`${name}: created.`);
        break;
      } catch (error) {
        // A failed answer does not prove the queue was not made.
        if ((await list()).some(queue => queue.queue_name === name)) {
          log(`${name}: created (the create call answered: ${reason(error)}).`);
          break;
        }
        log(`${name}: attempt ${attempt} refused: ${reason(error)}`);
        if (attempt === 3) {
          refused.push(name);
          break;
        }
        await delay(10_000);
      }
    }
  }
  if (refused.length) {
    try {
      const probe = await target.write<Item>('POST', path, {queue_name: probeQueue});
      await target.write('DELETE', path + '/' + segment(String(probe.queue_id)));
      log('A probe queue was created and deleted: the account creates queues, and only the names above are refused.');
    } catch (error) {
      log(`A probe queue is refused too: ${reason(error)}`);
    }
    throw new Error('Queues not created: ' + refused.join(', '));
  }
}

/** The shard a key belongs to: stable, and independent of how the keys are laid out. */
export const shardOf = (key: string, shards: number) => createHash('sha256').update(key).digest().readUInt32BE(0) % shards;

/**
 * What a background copy may write once the target is live. A key the target lacks is copied. A key the target holds
 * is left alone, unless `staleBefore` is given and the target's copy is older than it: then it is one of the move's
 * own earlier copies, which the application has not written since.
 */
export function backgroundSelect(shards: number, shard: number, staleBefore?: number) {
  return (object: S3Object, copy: S3Object | undefined) => shardOf(object.key, shards) === shard &&
    (!copy || (staleBefore !== undefined && Date.parse(copy.lastModified) < staleBefore));
}

type ShardOptions = {bucket: string; shards: number; shard: number; staleBefore?: number; attempts?: number};

/** Copies one shard of a deferred bucket. Safe to repeat and to run next to other shards and next to Super Slurper. */
export async function copyShard(source: Cloudflare, sourceToken: string, target: Cloudflare, options: ShardOptions,
  copy: typeof copyBucket = copyBucket, access: typeof r2Access = r2Access) {
  const {bucket, shards, shard} = options;
  if (source.id === target.id) throw new Error('The source and the target are the same account');
  if (!Number.isInteger(shards) || shards < 1 || shards > 64 || !Number.isInteger(shard) || shard < 0 || shard >= shards) {
    throw new Error('Use 1 to 64 shards and a shard from 0 to shards - 1');
  }
  if (/evidence/.test(bucket)) throw new Error('Evidence buckets are copied and verified by the final copy only');
  const resource: Resource = {kind: 'r2', name: bucket, policy: 'copy', bindings: [], refs: []};
  const keys = await access(source, sourceToken, target, run() + '-' + shard, {source: resource, target: resource});
  for (const note of keys.notes) log(note);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await copy(resource, keys, {source: source.id, target: target.id}, undefined,
          {log, select: backgroundSelect(shards, shard, options.staleBefore)});
        log(`R2 ${bucket} shard ${shard + 1} of ${shards}: copied ${result.copied} objects (${formatBytes(result.bytes)}) in ` +
          `${result.seconds.toFixed(0)} s, ${perHour(result.bytes, result.seconds)}` +
          (result.vanished ? `; ${result.vanished} no longer at the source` : '') + '.');
        return result;
      } catch (error) {
        // A stalled or refused object fails the pass. The next pass lists again and copies what is still missing.
        if (attempt === (options.attempts ?? 4)) throw error;
        log(`Pass ${attempt} stopped: ${error instanceof Error ? error.message : 'unknown failure'}. Starting again.`);
      }
    }
  } finally {
    await keys.release();
  }
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    confirm: {type: 'string'}, bucket: {type: 'string'}, env: {type: 'string'}, shards: {type: 'string'}, shard: {type: 'string'}, 'stale-before': {type: 'string'},
  }});
  const job = positionals[0];
  if (positionals.length !== 1 || !['peek', 'stubs', 'copy', 'queues', 'ensure-queues', 'access', 'empty', 'audit-secrets', 'store-turnstile', 'costs'].includes(job)) {
    throw new Error('Usage: side.ts peek [--bucket name] | stubs --confirm "APPLY stubs prod" | queues --bucket text | ' +
      'ensure-queues --bucket name,name --confirm "APPLY queues" | access | costs | ' +
      'copy --bucket name --shards n --shard i --confirm "APPLY copy <bucket>" | empty --env stage|qa [--confirm "APPLY empty <env>"] | audit-secrets | store-turnstile [--confirm "APPLY store turnstile-secret"]');
  }
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Side jobs run in the approved GitHub Actions workflow');
  if (job === 'stubs' && values.confirm !== 'APPLY stubs prod') throw new Error('Confirm with: APPLY stubs prod');
  // empty: no confirm is a dry run; any other text is refused rather than read as one
  if (job === 'empty' && values.confirm && values.confirm !== 'APPLY empty ' + values.env) throw new Error('Confirm with: APPLY empty <env>, or leave it empty for a dry run');
  const token = required('CF_MOVE_TARGET_API_TOKEN');
  const target = new Cloudflare(required('CF_MOVE_TARGET_ACCOUNT_ID'), token);
  if (job === 'store-turnstile' && values.confirm && values.confirm !== 'APPLY store turnstile-secret') {
    throw new Error('Confirm with: APPLY store turnstile-secret, or leave it empty for a check only');
  }
  if (job === 'store-turnstile') {
    const credentials = {account: target.id, token};
    await storeTurnstile(target, wranglerRunner({source: credentials, target: credentials}), run(), values.confirm === 'APPLY store turnstile-secret', log);
    return;
  }
  if (job === 'audit-secrets') {
    const credentials = {account: target.id, token};
    const failed = await auditSecrets(target, wranglerRunner({source: credentials, target: credentials}), run(), log);
    if (failed) process.exitCode = 1;
    return;
  }
  if (job === 'ensure-queues') {
    if (values.confirm !== 'APPLY queues') throw new Error('Confirm with: APPLY queues');
    await ensureQueues(target, (values.bucket ?? '').split(',').map(name => name.trim()).filter(Boolean));
    return;
  }
  if (job === 'costs') {
    // Read-only on both accounts. The source is the account production ran on until the move (CF_MOVE_SOURCE_*).
    const sourceId = process.env.CF_MOVE_SOURCE_ACCOUNT_ID;
    const sourceToken = process.env.CF_MOVE_SOURCE_API_TOKEN;
    const reader = target.withToken(token, true);
    if (sourceId && sourceToken && sourceId !== target.id) {
      const source = new Cloudflare(sourceId, sourceToken, fetch, undefined, true);
      await containerReport(source, 'source (before the move)', log);
      await aiReport(source, 'source (before the move)', log);
    } else log('No source account credentials: the source account is not read.');
    await containerReport(reader, 'target (production since the move)', log);
    await aiReport(reader, 'target (production since the move)', log);
    await costTables(target, log);
    return;
  }
  if (job === 'access') {
    // Each source token is tried: the deploy token may lack the Access permission the move's own token holds.
    const tokens = [...new Set([process.env.CF_MOVE_SOURCE_API_TOKEN, process.env.CLOUDFLARE_API_TOKEN].filter((value): value is string => Boolean(value)))];
    const sourceId = process.env.CF_MOVE_SOURCE_ACCOUNT_ID || required('CLOUDFLARE_ACCOUNT_ID');
    if (sourceId === target.id) throw new Error('The source and the target are the same account');
    let failure: unknown;
    for (const [index, sourceToken] of tokens.entries()) {
      try {
        await compareAccess(new Cloudflare(sourceId, sourceToken, fetch, undefined, true), target.withToken(token, true));
        return;
      } catch (error) {
        failure = error;
        if (index + 1 < tokens.length) log('Trying the other source token.');
      }
    }
    throw failure ?? new Error('No source token is configured');
  }
  if (job === 'copy' || job === 'queues') {
    const bucket = values.bucket ?? '';
    // Until the CI credentials flip, CLOUDFLARE_* are the source account. CF_MOVE_SOURCE_* override them afterwards.
    const sourceToken = process.env.CF_MOVE_SOURCE_API_TOKEN || required('CLOUDFLARE_API_TOKEN');
    const source = new Cloudflare(process.env.CF_MOVE_SOURCE_ACCOUNT_ID || required('CLOUDFLARE_ACCOUNT_ID'), sourceToken,
      fetch, undefined, job === 'queues');
    if (source.id === target.id) throw new Error('The source and the target are the same account');
    if (job === 'queues') {
      if (!bucket) throw new Error('queues needs --bucket <part of the queue name>');
      await sourceQueues(source, bucket);
      return;
    }
    if (!bucket || values.confirm !== 'APPLY copy ' + bucket) throw new Error('Confirm with: APPLY copy <bucket>');
    const staleBefore = values['stale-before'] ? Date.parse(values['stale-before']) : undefined;
    if (staleBefore !== undefined && !Number.isFinite(staleBefore)) throw new Error('--stale-before must be an ISO time');
    await copyShard(source, sourceToken, target, {bucket, shards: Number(values.shards), shard: Number(values.shard), staleBefore});
    return;
  }
  const {s3, close} = await stateClient(target, token, run(), actionsMask);
  try {
    if (job === 'peek') await peek(target, s3, values.bucket || undefined);
    else if (job === 'empty') await emptyEnv(target, s3, values.env ?? '', values.confirm === 'APPLY empty ' + values.env);
    else await stubs(target, token, s3, 'prod');
  } finally {
    await close();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write('cf-move side: ' + (error instanceof Error ? error.message : 'unknown failure') + '\n');
    process.exitCode = 1;
  });
}
