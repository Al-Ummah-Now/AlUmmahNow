import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import { readJson, writeJson } from './files.ts';
import type { Inventory } from './inventory.ts';
import type { IdMap } from './provision.ts';
import { wranglerCommand, wranglerTail } from './copy.ts';

// Secrets Store relay. Cloudflare's API never returns stored values, so a temporary Worker in the source account
// reads each value through a binding and writes it to the target store. A second temporary Worker in the target
// account reads the copies back. Both return HMAC-SHA256 digests keyed with a per-run key, and this module compares
// them name by name. Values never reach this process, its logs, its errors or its report.

export type Side = 'source' | 'target';
export type RelaySecret = { name: string; binding: string; referenced: boolean; scopes?: string[]; comment: string };
export type RelayPlan = {
  sourceAccount: string; targetAccount?: string; sourceStore: string; targetStore?: string; secrets: RelaySecret[];
};
export type RelayStatus = 'created' | 'updated' | 'skipped-verified' | 'failed' | 'read-failed' | 'unknown' | 'not-attempted';
export type RelayReport = {
  version: 1; generatedAt: string; sourceAccount: string; targetAccount: string; sourceStore: string; targetStore: string;
  total: number; matched: number; allMatched: boolean;
  names: { name: string; referenced: boolean; relay: RelayStatus; present: boolean; matched: boolean }[];
};
type Reply = { status: number; json: unknown };
export type RelayDeps = {
  /** Runs Wrangler with the given side's credentials. Arguments never contain secret values. */
  wrangler(side: Side, args: string[]): void;
  /** POSTs JSON to a relay Worker with a bearer token. */
  post(url: string, body: unknown, bearer: string): Promise<Reply>;
  log(line: string): void;
  /** Hides a generated secret from the Actions log before it is used. */
  mask(value: string): void;
  delay(ms: number): Promise<void>;
};
export type RelayRun = {
  directory: string;
  plan: RelayPlan;
  /** Client for the source account: workers.dev subdomain and script lookups (read-only is enough). */
  source: Cloudflare;
  /** Client for the target account with the migration token: store listing, lookups and minting the relay token. */
  target: Cloudflare;
  credentials: { digestKey: string; relayAuth: string };
  run: string;
  deps?: Partial<RelayDeps>;
  rounds?: number;
  verifyAttempts?: number;
  /** Attempts per Worker call while a fresh workers.dev script reaches the edge (5 s apart). */
  callAttempts?: number;
};

const compatibilityDate = '2025-04-12';
/** Names per Worker request. Each name costs one store read and at most one API call, well inside subrequest limits. */
export const maxBatch = 20;
const workerModule = fileURLToPath(new URL('./relay-worker.mjs', import.meta.url));
export const reportPath = (directory: string) => join(directory, 'secrets-relay', 'report.json');
/** Non-secret record of what a run created (relay Worker names, minted token id), so an always() step can clean up. */
export const pendingPath = (directory: string) => join(directory, 'secrets-relay', 'pending.json');
type Pending = { tokenId?: string; workers: {side: Side; script: string}[] };
const storeSecretsPath = (cf: Cloudflare, store: string) => cf.account + '/secrets_store/stores/' + segment(store) + '/secrets';

function storeOf(inventory: Inventory) {
  const stores = inventory.resources.filter(r => r.kind === 'store');
  if (stores.length > 1 || (stores[0] && !stores[0].id)) throw new Error(`Expected one Secrets Store in the ${inventory.env} inventory, found ${stores.length}`);
  return stores[0]?.id;
}

/**
 * Builds the binding plan from the private source snapshot: every name in the source store, including names no
 * config references. With no snapshot (public dry run) it falls back to the names the tracked configs reference.
 */
export function relayPlan(entries: {inventory: Inventory; dashboard?: Dashboard}[], map?: IdMap): RelayPlan {
  if (!entries.length) throw new Error('Secrets relay needs at least one inventory');
  const stores = new Set(entries.map(entry => storeOf(entry.inventory)).filter((id): id is string => Boolean(id)));
  if (stores.size !== 1) throw new Error(`Expected one Secrets Store across the inventories, found ${stores.size}`);
  const [sourceStore] = stores;
  const referenced = new Set(entries.flatMap(entry => entry.inventory.workers.flatMap(worker => worker.storeSecrets))
    .filter((name): name is string => Boolean(name)));
  const rows = new Map<string, Item>();
  const dashboards = entries.map(entry => entry.dashboard).filter((d): d is Dashboard => Boolean(d));
  for (const dashboard of dashboards) {
    const listed = dashboard.results['store/' + sourceStore];
    if (!Array.isArray(listed)) throw new Error('Private snapshot has no Secrets Store listing for ' + sourceStore);
    for (const row of listed as Item[]) rows.set(String(row.name), row);
  }
  if (!dashboards.length) for (const name of referenced) rows.set(name, {name});
  const missing = [...referenced].filter(name => !rows.has(name)).sort();
  if (missing.length) throw new Error('Source store snapshot is missing referenced names: ' + missing.join(', '));
  const unscoped = [...rows.values()].filter(row => Array.isArray(row.scopes) && !row.scopes.includes('workers'))
    .map(row => String(row.name)).sort();
  if (unscoped.length) {
    throw new Error('These source secrets lack the workers scope, so no Worker can read them. Add the scope in the source store: ' +
      unscoped.join(', '));
  }
  const accounts = new Set(dashboards.map(d => d.sourceAccount));
  if (accounts.size > 1) throw new Error('Snapshots belong to different source accounts');
  const names = [...rows.keys()].sort();
  for (const name of names) if (!/^[A-Za-z0-9_.-]{1,255}$/.test(name)) throw new Error('Unexpected Secrets Store name: ' + name);
  return {
    sourceAccount: dashboards[0]?.sourceAccount ?? '', targetAccount: map?.targetAccount, sourceStore,
    targetStore: map ? map.ids[sourceStore] : undefined,
    secrets: names.map((name, index) => {
      const row = rows.get(name)!;
      return {
        name, binding: 'S' + String(index).padStart(3, '0'), referenced: referenced.has(name),
        scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : ['workers'],
        comment: typeof row.comment === 'string' && row.comment ? row.comment : 'Relayed by cf-move',
      };
    }),
  };
}

export function workerConfig(name: string, account: string, store: string, secrets: RelaySecret[]) {
  return {
    name, main: 'relay-worker.mjs', compatibility_date: compatibilityDate, account_id: account,
    workers_dev: true, preview_urls: false, logpush: false, observability: {enabled: false},
    secrets_store_secrets: secrets.map(secret => ({binding: secret.binding, store_id: store, secret_name: secret.name})),
    vars: catalogVars(secrets),
  };
}

/** Workers text bindings are limited to about 5 kB each, so the name catalog is split over numbered vars. */
export const catalogVarBytes = 4000;
export function catalogVars(secrets: RelaySecret[]) {
  const vars: Record<string, string> = {};
  let rows: unknown[] = [];
  const flush = () => {
    if (rows.length) vars['RELAY_SECRETS_' + String(Object.keys(vars).length).padStart(3, '0')] = JSON.stringify(rows);
    rows = [];
  };
  for (const {name, binding, scopes, comment} of secrets) {
    const row = {name, binding, scopes, comment};
    if (Buffer.byteLength(JSON.stringify([row])) > catalogVarBytes) throw new Error('Secrets Store entry metadata is too large to relay: ' + name);
    if (Buffer.byteLength(JSON.stringify([...rows, row])) > catalogVarBytes) flush();
    rows.push(row);
  }
  flush();
  return vars;
}

function scriptName(kind: 'src' | 'dst', run: string) {
  const id = run.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 32);
  if (!id) throw new Error('Relay run id is empty');
  return `cf-move-relay-${kind}-${id}`;
}

function chunks<T>(rows: T[], size = maxBatch) {
  const result: T[][] = [];
  for (let i = 0; i < rows.length; i += size) result.push(rows.slice(i, i + size));
  return result;
}

const defaultDeps: RelayDeps = {
  wrangler: () => {
    throw new Error('Relay Wrangler runner is not configured');
  },
  async post(url, body, bearer) {
    const response = await fetch(url, {
      method: 'POST', headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'},
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(120_000),
    });
    return {status: response.status, json: await response.json().catch(() => null)};
  },
  log: line => void process.stdout.write(line + '\n'),
  mask: value => {
    if (process.env.GITHUB_ACTIONS === 'true') process.stdout.write('::add-mask::' + value + '\n');
  },
  delay: sleep,
};

const storeGroup = /^Secrets Store (Write|Edit)$/;
export const relayTokenLifetimeMs = 2 * 60 * 60 * 1000;

/**
 * Mints a short-lived account-owned token for the target account allowing only Secrets Store writes, then checks it
 * with the verify call and reads its policies back. Never falls back to another token: any failure throws, and a
 * token that was created but failed its checks is revoked before the error propagates.
 */
export async function mintStoreToken(target: Cloudflare, run: string, onCreated: (id: string) => void, mask: (value: string) => void,
  now = Date.now()) {
  const groups = await target.list<Item>(target.account + '/tokens/permission_groups');
  const matches = groups.filter(group => storeGroup.test(String(group.name)) &&
    (!Array.isArray(group.scopes) || group.scopes.includes('com.cloudflare.api.account')));
  if (matches.length !== 1) throw new Error(`Expected one Secrets Store write permission group in the target account, found ${matches.length}`);
  const groupId = String(matches[0].id);
  const resource = 'com.cloudflare.api.account.' + target.id;
  const expiresOn = new Date(now + relayTokenLifetimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let created: {id?: string; value?: string};
  try {
    created = await target.write<{id?: string; value?: string}>('POST', target.account + '/tokens', {
      name: 'cf-move-secrets-relay-' + run, expires_on: expiresOn,
      policies: [{effect: 'allow', resources: {[resource]: '*'}, permission_groups: [{id: groupId}]}],
    });
  } catch (error) {
    throw new Error('Could not mint the relay token. The target migration token needs Account API Tokens Edit. ' +
      (error instanceof Error ? error.message : ''));
  }
  if (typeof created?.id !== 'string' || !created.id || typeof created.value !== 'string' || !created.value) {
    throw new Error('Cloudflare returned no relay token');
  }
  const token = {id: created.id, value: created.value};
  mask(token.value);
  onCreated(token.id);
  try {
    const verified = await target.withToken(token.value, true).get<{id?: string; status?: string; expires_on?: string}>(
      target.account + '/tokens/verify');
    if (verified?.id !== token.id || verified.status !== 'active') throw new Error('Relay token did not verify as active');
    const details = await target.get<{policies?: Item[]; expires_on?: string}>(target.account + '/tokens/' + segment(token.id));
    const policies = details?.policies ?? [];
    const policy = policies[0] ?? {};
    const resources = policy.resources as Record<string, unknown> | undefined;
    const permissionGroups = (policy.permission_groups as Item[] | undefined) ?? [];
    const expires = Date.parse(String(details?.expires_on ?? verified.expires_on ?? ''));
    const scoped = policies.length === 1 && policy.effect === 'allow' &&
      resources && Object.keys(resources).length === 1 && resources[resource] === '*' &&
      permissionGroups.length === 1 && permissionGroups[0].id === groupId &&
      Number.isFinite(expires) && expires <= now + relayTokenLifetimeMs + 60_000;
    if (!scoped) throw new Error('Relay token scope check failed: it must allow only Secrets Store writes on the target account and expire within 2 hours');
  } catch (error) {
    await revokeToken(target, token.id).catch(() => {});
    throw error;
  }
  return {...token, group: String(matches[0].name)};
}

async function revokeToken(target: Cloudflare, id: string) {
  try {
    await target.write('DELETE', target.account + '/tokens/' + segment(id));
  } catch (error) {
    // Already gone counts as revoked.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}

function readPending(directory: string): Pending {
  return existsSync(pendingPath(directory)) ? readJson<Pending>(pendingPath(directory)) : {workers: []};
}

/**
 * Deletes relay Workers and revokes the relay token recorded in pending.json. runRelay calls it in finally, and
 * the workflow's always() step calls it through `secrets-relay --cleanup` in case the process itself died.
 */
export async function cleanupRelay(directory: string, clients: Record<Side, Cloudflare>, deps: Pick<RelayDeps, 'wrangler' | 'log'>,
  configs: Partial<Record<string, string>> = {}) {
  const pending = readPending(directory);
  const problems: string[] = [];
  const remaining: Pending = {workers: []};
  for (const {side, script} of [...pending.workers].reverse()) {
    const cf = clients[side];
    try {
      deps.wrangler(side, ['delete', script, '--force', ...(configs[script] ? ['--config', configs[script]!] : [])]);
    } catch {
      // The deploy may have failed before the script existed. Only a script that is still there is a leftover.
      const exists = await cf.optional(cf.account + '/workers/scripts/' + segment(script) + '/settings').catch(() => true);
      if (exists) {
        problems.push(`Worker ${script} (${side})`);
        remaining.workers.unshift({side, script});
      }
    }
  }
  if (pending.tokenId) {
    try {
      await revokeToken(clients.target, pending.tokenId);
    } catch {
      problems.push('relay token ' + pending.tokenId);
      remaining.tokenId = pending.tokenId;
    }
  }
  if (problems.length) {
    writeJson(pendingPath(directory), remaining);
    deps.log('Could not clean up: ' + problems.join(', ') + '. Remove them in the dashboard now.');
    throw new Error('Relay cleanup failed for ' + problems.join(', '));
  }
  rmSync(pendingPath(directory), {force: true});
}

/** Wrangler runner for the protected runner. Credentials travel in a minimal environment, never in arguments. */
export function wranglerRunner(credentials: Record<Side, {account: string; token: string}>, cwd = process.cwd()) {
  return (side: Side, args: string[]) => {
    const {account, token} = credentials[side];
    const env: NodeJS.ProcessEnv = {CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false', CI: 'true'};
    for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'PNPM_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const [bin, prefix] = wranglerCommand();
    // Secret commands stay silent. Deploy and delete output carries no values, so their error tail is shown.
    const quiet = args[0] === 'secret';
    try {
      execFileSync(bin, [...prefix, ...args], {cwd, env, stdio: ['ignore', 'ignore', quiet ? 'ignore' : 'pipe'], maxBuffer: 16 * 1024 * 1024});
    } catch (error) {
      throw new Error(`Wrangler ${args[0]}${args[0] === 'secret' ? ' ' + args[1] : ''} failed in the ${side} account` +
        (quiet ? '' : '\n' + wranglerTail(error)));
    }
  };
}

function previousMatches(directory: string, plan: RelayPlan, target: string) {
  const path = reportPath(directory);
  if (!existsSync(path)) return new Set<string>();
  const report = readJson<RelayReport>(path);
  if (report.version !== 1 || report.sourceAccount !== plan.sourceAccount || report.targetAccount !== target ||
      report.sourceStore !== plan.sourceStore || report.targetStore !== plan.targetStore) return new Set<string>();
  return new Set(report.names.filter(row => row.matched).map(row => row.name));
}

type Result = { name: string; status: string; digest?: string; httpStatus?: number; codes?: number[] };

function results(reply: Reply, names: string[]): Result[] {
  const wanted = new Set(names);
  const rows = (reply.json as {results?: unknown})?.results;
  if (reply.status !== 200 || !Array.isArray(rows)) {
    return names.map(name => ({name, status: 'failed', httpStatus: reply.status}));
  }
  const found = new Map<string, Result>();
  for (const row of rows as Result[]) {
    if (!row || typeof row.name !== 'string' || !wanted.has(row.name) || typeof row.status !== 'string') continue;
    if (row.digest !== undefined && !/^[0-9a-f]{64}$/.test(row.digest)) continue;
    found.set(row.name, {
      name: row.name, status: row.status, digest: row.digest,
      httpStatus: Number.isInteger(row.httpStatus) ? row.httpStatus : undefined,
      codes: Array.isArray(row.codes) ? row.codes.filter(Number.isInteger) : undefined,
    });
  }
  return names.map(name => found.get(name) ?? {name, status: 'failed'});
}

export async function runRelay(options: RelayRun): Promise<RelayReport> {
  const deps: RelayDeps = {...defaultDeps, ...options.deps};
  const {plan, source, target, credentials, directory} = options;
  const rounds = options.rounds ?? 3;
  const verifyAttempts = options.verifyAttempts ?? 3;
  if (!plan.targetStore) throw new Error('ID map has no target Secrets Store for ' + plan.sourceStore);
  if (source.id !== plan.sourceAccount) throw new Error('Relay source client does not match the snapshot account');
  if (target.id === source.id) throw new Error('Target account must differ from source account');
  for (const [label, value] of [['digest key', credentials.digestKey], ['relay bearer', credentials.relayAuth]] as const) {
    if (!/^[0-9a-f]{64,}$/i.test(value)) throw new Error(`Relay ${label} must be at least 32 random bytes in hex`);
  }
  const targetStore = plan.targetStore;
  const names = plan.secrets.map(secret => secret.name);
  const previous = previousMatches(directory, plan, target.id);
  const relay = new Map<string, RelayStatus>(names.map(name => [name, previous.has(name) ? 'skipped-verified' : 'not-attempted']));
  const pending = readPending(directory);
  if (pending.tokenId || pending.workers.length) throw new Error('A previous relay run left resources behind. Run secrets-relay --cleanup first.');
  const work = mkdtempSync(join(tmpdir(), 'cf-move-relay-'));
  const configs: Record<string, string> = {};
  const record = (change: (state: Pending) => void) => {
    change(pending);
    writeJson(pendingPath(directory), pending);
  };
  const listTarget = async () => new Map((await target.list<Item>(storeSecretsPath(target, targetStore), {per_page: 50}))
    .filter(row => row.status !== 'deleted')
    .map(row => [String(row.name), String(row.id)]));
  const workersUrl = async (cf: Cloudflare, script: string) => {
    const {subdomain} = await ensureSubdomain(cf);
    if (!subdomain || !/^[a-z0-9-]+$/i.test(subdomain)) throw new Error('The account has no workers.dev subdomain');
    return `https://${script}.${subdomain}.workers.dev`;
  };
  const deploy = async (side: Side, cf: Cloudflare, script: string, store: string, secrets: RelaySecret[], workerSecrets: Record<string, string>) => {
    const dir = join(work, side);
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir, {mode: 0o700});
    const config = join(dir, 'wrangler.json');
    const bulk = join(dir, 'secrets.json');
    writeJsonPrivate(config, workerConfig(script, cf.id, store, secrets));
    copyFileSync(workerModule, join(dir, 'relay-worker.mjs'));
    configs[script] = config;
    record(state => state.workers.push({side, script}));
    deps.wrangler(side, ['deploy', '--config', config]);
    try {
      writeJsonPrivate(bulk, workerSecrets);
      deps.wrangler(side, ['secret', 'bulk', bulk, '--name', script, '--config', config]);
    } finally {
      rmSync(bulk, {force: true});
    }
    return workersUrl(cf, script);
  };
  const call = async (url: string, path: '/relay' | '/digests', body: {names: string[]; existing?: Record<string, string>}) => {
    let reply: Reply = {status: 0, json: null};
    for (let attempt = 0; attempt < (options.callAttempts ?? 60); attempt++) {
      try {
        reply = await deps.post(url + path, body, credentials.relayAuth);
      } catch {
        reply = {status: 0, json: null};
      }
      // A fresh workers.dev script and its secrets take a few seconds to reach every edge.
      if (reply.status === 200 || reply.status === 400) break;
      await deps.delay(5_000);
    }
    return results(reply, body.names);
  };
  let failure: unknown;
  let report: RelayReport | undefined;
  try {
    const srcScript = scriptName('src', options.run);
    const dstScript = scriptName('dst', options.run);
    const storeToken = await mintStoreToken(target, options.run, id => record(state => void (state.tokenId = id)), deps.mask);
    deps.log(`Minted relay token ${storeToken.id}: permission group "${storeToken.group}" on the target account only, expires in 2 hours.`);
    deps.log(`Relaying ${names.length} Secrets Store names (${previous.size} already verified) through ${srcScript}.`);
    const srcUrl = await deploy('source', source, srcScript, plan.sourceStore, plan.secrets, {
      TARGET_API_TOKEN: storeToken.value, TARGET_ACCOUNT_ID: target.id, TARGET_STORE_ID: targetStore,
      DIGEST_KEY: credentials.digestKey, RELAY_AUTH: credentials.relayAuth,
    });
    const done = (status?: RelayStatus) => status === 'created' || status === 'updated' || status === 'skipped-verified';
    for (let round = 1; round <= rounds; round++) {
      const pending = names.filter(name => !done(relay.get(name)));
      if (!pending.length) break;
      if (round > 1) await deps.delay(10_000);
      const existing = await listTarget();
      for (const batch of chunks(pending)) {
        const ids = Object.fromEntries(batch.filter(name => existing.has(name)).map(name => [name, existing.get(name)!]));
        for (const row of await call(srcUrl, '/relay', {names: batch, existing: ids})) {
          relay.set(row.name, (['created', 'updated', 'read-failed', 'unknown'].includes(row.status) ? row.status : 'failed') as RelayStatus);
          if (row.status === 'failed') {
            deps.log(`Relay write failed for ${row.name} (HTTP ${row.httpStatus ?? 'none'}${row.codes?.length ? ', codes ' + row.codes.join(',') : ''}).`);
          }
        }
      }
      const counts = new Map<string, number>();
      for (const name of pending) counts.set(relay.get(name)!, (counts.get(relay.get(name)!) ?? 0) + 1);
      deps.log(`Relay round ${round}: ` + [...counts].map(([status, count]) => `${count} ${status}`).join(', ') + '.');
    }

    const present = await listTarget();
    const bound = plan.secrets.filter(secret => present.has(secret.name));
    const matched = new Set<string>();
    if (bound.length) {
      deps.log(`Verifying ${bound.length} target names through ${dstScript}.`);
      const dstUrl = await deploy('target', target, dstScript, targetStore, bound, {
        DIGEST_KEY: credentials.digestKey, RELAY_AUTH: credentials.relayAuth,
      });
      for (let attempt = 1; attempt <= verifyAttempts; attempt++) {
        const open = bound.map(secret => secret.name).filter(name => !matched.has(name));
        if (!open.length) break;
        if (attempt > 1) await deps.delay(10_000);
        const sourceDigests = new Map<string, string | undefined>();
        const targetDigests = new Map<string, string | undefined>();
        for (const batch of chunks(open)) {
          for (const row of await call(srcUrl, '/digests', {names: batch})) sourceDigests.set(row.name, row.status === 'ok' ? row.digest : undefined);
          for (const row of await call(dstUrl, '/digests', {names: batch})) targetDigests.set(row.name, row.status === 'ok' ? row.digest : undefined);
        }
        for (const name of open) {
          const expected = sourceDigests.get(name);
          if (expected && expected === targetDigests.get(name)) matched.add(name);
        }
      }
    }
    report = {
      version: 1, generatedAt: new Date().toISOString(), sourceAccount: plan.sourceAccount, targetAccount: target.id,
      sourceStore: plan.sourceStore, targetStore, total: names.length, matched: matched.size, allMatched: matched.size === names.length,
      names: plan.secrets.map(secret => ({
        name: secret.name, referenced: secret.referenced, relay: relay.get(secret.name)!,
        present: present.has(secret.name), matched: matched.has(secret.name),
      })),
    };
    writeJson(reportPath(directory), report);
    deps.log(`Verified ${matched.size} of ${names.length} names. Report: ${reportPath(directory)}`);
  } catch (error) {
    failure = error;
  } finally {
    try {
      await cleanupRelay(directory, {source, target}, deps, configs);
    } catch (error) {
      failure ??= error;
    }
    rmSync(work, {recursive: true, force: true});
  }
  if (failure) throw failure;
  const bad = report!.names.filter(row => !row.matched);
  if (bad.length) {
    const group = (filter: (row: RelayReport['names'][number]) => boolean) => bad.filter(filter).map(row => row.name).join(', ');
    const missing = group(row => !row.present);
    const mismatched = group(row => row.present);
    throw new Error('Secrets Store relay is not verified.' + (missing ? ' Missing in target: ' + missing + '.' : '') +
      (mismatched ? ' Digest mismatch or unreadable: ' + mismatched + '.' : '') + ' Fix the cause and run secrets-relay again.');
  }
  return report!;
}

/**
 * A new account has no workers.dev subdomain until one is registered. The relay's verifier needs one in the target,
 * so register `alummahnow-<first 8 of the account id>` once. This only adds to the account.
 */
export async function ensureSubdomain(cf: Cloudflare) {
  let current: {subdomain?: string} | undefined;
  try {
    current = await cf.get<{subdomain?: string}>(cf.account + '/workers/subdomain');
  } catch (error) {
    if (!(error instanceof ApiError) || ![400, 404].includes(error.status)) throw error;
  }
  if (current?.subdomain) return current;
  return cf.write<{subdomain?: string}>('PUT', cf.account + '/workers/subdomain', {subdomain: 'alummahnow-' + cf.id.slice(0, 8)});
}

function writeJsonPrivate(path: string, value: unknown) {
  rmSync(path, {force: true});
  writeFileSync(path, JSON.stringify(value), {mode: 0o600, flag: 'wx'});
}

/** Cutover preflight: every name in the source store must be relayed and verified for this account pair. */
export function assertRelayVerified(directory: string, plan: RelayPlan, targetAccount: string) {
  const path = reportPath(directory);
  if (!existsSync(path)) throw new Error('Run secrets-relay first: no relay report at ' + path);
  const report = readJson<RelayReport>(path);
  if (report.version !== 1 || report.sourceAccount !== plan.sourceAccount || report.targetAccount !== targetAccount ||
      report.sourceStore !== plan.sourceStore || report.targetStore !== plan.targetStore) {
    throw new Error('The secrets relay report belongs to another account pair or store');
  }
  const matched = new Set(report.names.filter(row => row.matched).map(row => row.name));
  const open = plan.secrets.map(secret => secret.name).filter(name => !matched.has(name));
  if (!report.allMatched || open.length) {
    throw new Error('Secrets relay is not verified for: ' + (open.join(', ') || 'unknown names') + '. Run secrets-relay again.');
  }
}

export function relayDryRun(plan: RelayPlan, fromSnapshot: boolean) {
  return {
    step: 'secrets-relay',
    names: fromSnapshot ? 'private source snapshot (all store entries)' :
      'tracked configs only; the protected runner adds unreferenced store entries from the private snapshot',
    sourceStore: plan.sourceStore,
    targetStore: plan.targetStore ?? 'from id-map.json at apply time',
    total: plan.secrets.length,
    referenced: plan.secrets.filter(secret => secret.referenced).length,
    batchSize: maxBatch,
    actions: [
      'Mint a 2-hour target account token allowing only Secrets Store writes, mask it, and check it with the verify call and its policies',
      'Deploy relay Worker cf-move-relay-src-<run> to the source account with one Secrets Store binding per name',
      'Set TARGET_API_TOKEN (the minted token), TARGET_ACCOUNT_ID, TARGET_STORE_ID, DIGEST_KEY and RELAY_AUTH with wrangler secret bulk from a removed temp file',
      `POST /relay in batches of ${maxBatch}: create missing target secrets, update existing ones, skip names verified by an earlier report`,
      'Deploy verifier Worker cf-move-relay-dst-<run> to the target account bound to the target copies',
      'Compare HMAC-SHA256 digests from both Workers name by name and write secrets-relay/report.json without digests',
      'Delete both Workers and revoke the minted token, also on failure',
    ],
    bindings: plan.secrets.map(({binding, name, referenced}) => ({binding, name, referenced})),
  };
}
