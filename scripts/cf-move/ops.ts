import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import { required } from './copy.ts';
import { type Environment, type Inventory } from './inventory.ts';
import { type IdMap } from './provision.ts';
import { createHash } from 'node:crypto';

const org = 'Al-Ummah-Now';
const auth = org + '/AlUmmahNowAuth';
const secretNames = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'] as const;
type Run = (command: string, args: string[], options?: {input?: string; env?: NodeJS.ProcessEnv; cwd?: string}) => string;

function run(command: string, args: string[], options: {input?: string; env?: NodeJS.ProcessEnv; cwd?: string} = {}) {
  const result = spawnSync(command, args, {
    input: options.input, env: options.env, cwd: options.cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.status !== 0) throw new Error(command + ' ' + args.slice(0, 2).join(' ') + ' failed');
  return result.stdout.trim();
}

export function secretRotation(token: string, command: Run = run) {
  if (!token) throw new Error('Set CF_MOVE_GH_ORG_ADMIN_TOKEN to an organization Secrets-write credential');
  const gh = (args: string[], input?: string) => command('gh', args, {
    input, env: {...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: '1'},
  });
  const scopes = secretNames.map(name => {
    const path = 'orgs/' + org + '/actions/secrets/' + name;
    const {visibility} = JSON.parse(gh(['api', path])) as {visibility: string};
    if (visibility === 'selected') {
      const raw = gh(['api', path + '/repositories?per_page=100', '--paginate', '--jq', '.repositories[].name']);
      const repos = raw.split(/\s+/).filter(Boolean).sort();
      if (!repos.length || repos.some(repo => !/^AlUmmahNow[A-Za-z0-9-]*$/.test(repo))) {
        throw new Error('Review the existing repository scope for organization secret ' + name);
      }
      return ['--org', org, '--visibility', 'selected', '--repos', repos.join(',')];
    }
    if (visibility !== 'all' && visibility !== 'private') throw new Error('Unexpected Actions organization secret visibility');
    return ['--org', org, '--visibility', visibility];
  });
  for (const name of secretNames) gh(['api', 'repos/' + auth + '/actions/secrets/' + name]);
  return (target: {account: string; token: string}) => {
    if (!/^[a-f0-9]{32}$/i.test(target.account) || !target.token) throw new Error('Missing target credentials for Actions rotation');
    for (const [index, name] of secretNames.entries()) {
      const value = name === 'CLOUDFLARE_ACCOUNT_ID' ? target.account : target.token;
      gh(['secret', 'set', name, ...scopes[index]], value);
      gh(['secret', 'set', name, '--repo', auth], value);
    }
  };
}

function host(prefix: string, env: Environment) {
  return 'https://' + prefix + (env === 'prod' ? '' : '.' + env) + '.alummahnow.net';
}

type D1Result = {results: {status: string}[]; success: boolean};

export async function reportDlq(
  source: Cloudflare, inventory: Inventory, queue: string, count: number, migration: string, key: string,
  request = fetch, delay = sleep,
) {
  if (!inventory.resources.some(r => r.kind === 'queue' && r.name === queue && r.policy === 'dlq') ||
      !Number.isSafeInteger(count) || count < 1 || !key) throw new Error('Invalid DLQ report input');
  const reports = inventory.resources.find(r => r.kind === 'd1' && r.name.includes('al-ummah-now-reports'));
  if (!reports?.id) throw new Error('Reports database missing from inventory');
  const itemKey = 'cf-move:' + migration.slice(0, 16) + ':' + queue;
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const reference = [...createHash('sha256').update(itemKey).digest().subarray(0, 8)]
    .map(byte => alphabet[byte & 31]).join('');
  const action = {key: itemKey, source: 'dlq', title: 'Cloudflare migration dead-letter backlog', itemType: 'queue', itemId: queue};
  const exists = async () => {
    const result = await source.write<D1Result[]>('POST', source.account + '/d1/database/' + segment(reports.id!) + '/query', {
      sql: "SELECT status FROM error_actions WHERE item_key = ? AND status IN ('open','retrying')",
      params: [itemKey],
    });
    if (!result[0]?.success) throw new Error('DLQ report confirmation query failed');
    return Boolean(result[0].results.length);
  };
  if (await exists()) return;
  const response = await request(host('admin.api', inventory.env) + '/internal/errors', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: {'X-API-Key': key, 'Content-Type': 'application/json'},
    body: JSON.stringify({events: [{
      app: 'admin-api', kind: 'action', ref: 'ERR-' + reference.slice(0, 4) + '-' + reference.slice(4), action,
      message: queue + ' has ' + count + ' pending messages at the Cloudflare cutover.',
    }]}),
  });
  if (response.status !== 202) throw new Error('Admin Errors rejected DLQ report for ' + queue + ' (HTTP ' + response.status + ')');
  await response.body?.cancel();
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await exists()) return;
    await delay(3000);
  }
  throw new Error('DLQ report was accepted but not persisted for ' + queue);
}

export async function rebuildDerived(
  root: string, inventory: Inventory, target: Cloudflare, map: IdMap, token: string,
  searchKey: string, command: Run = run, delay = sleep,
) {
  const env = inventory.env;
  const feed = inventory.resources.find(r => r.kind === 'kv' && r.name === 'FEED');
  const snapshot = inventory.resources.find(r => r.kind === 'kv' && r.name === 'CONTENT_SNAPSHOT');
  const www = inventory.workers.find(worker => /al-ummah-now-www(?:-qa|-stage)?$/.test(worker.name));
  if (!feed?.id || !snapshot?.id || !www || !map.ids[feed.id] || !map.ids[snapshot.id] || !searchKey) {
    throw new Error('Missing target search or derived KV configuration for ' + env);
  }
  const scope = {...process.env, CLOUDFLARE_ACCOUNT_ID: target.id, CLOUDFLARE_API_TOKEN: token, WRANGLER_SEND_METRICS: 'false'};
  command('bash', ['apps/api-videos/scripts/search-backfill.sh', host('videos.api', env)], {
    cwd: join(root, 'AlUmmahNow'), env: {...scope, INTERNAL_API_KEY: searchKey},
  });
  command('node', ['--experimental-strip-types', 'scripts/release/feed-format.ts', '--env', env === 'prod' ? 'production' : env], {
    cwd: join(root, 'AlUmmahNowCMS'), env: scope,
  });
  // www's existing scheduled handler is the only CMS snapshot writer.
  const saved = await target.get<{schedules: {cron: string}[]}>(target.account + '/workers/scripts/' + segment(www.name) + '/schedules');
  const desired = www.crons.map(cron => ({cron}));
  if (!desired.length) throw new Error('www snapshot schedule missing for ' + env);
  if (desired.some(({cron}) => !saved.schedules.some(schedule => schedule.cron === cron))) {
    await target.write('PUT', target.account + '/workers/scripts/' + segment(www.name) + '/schedules', desired);
  }
  const keys = (id: string, prefix: string) =>
    target.list<{name: string}>(target.account + '/storage/kv/namespaces/' + segment(id) + '/keys', {prefix, limit: 1000}, undefined, true);
  for (let attempt = 0; attempt < 30; attempt++) {
    const [heads, snapshots] = await Promise.all([keys(map.ids[feed.id], 'feed:'), keys(map.ids[snapshot.id], 'v1:/')]);
    if (['ar', 'en'].every(locale => heads.some(key => key.name === 'feed:' + locale + ':head')) && snapshots.length) return;
    if (attempt < 29) await delay(30_000);
  }
  throw new Error('Derived KV did not populate for ' + env);
}

export const internalKey = (env: Environment) => required('CF_MOVE_INTERNAL_API_KEY_' + env.toUpperCase());
