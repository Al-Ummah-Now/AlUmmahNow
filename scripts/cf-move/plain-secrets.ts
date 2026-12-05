import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Cloudflare, segment } from './cloudflare.ts';
import { d1Query } from './copy.ts';
import { configFiles, selections, type Config, type Inventory } from './inventory.ts';
import type { IdMap } from './provision.ts';

const appRepo = 'Al-Ummah-Now/AlUmmahNow';
const authRepo = appRepo + 'Auth';
type Fresh = {worker: string; name: string; gh?: {repo: string; name: string}[]};
/** `store`: the consumer binds a Secrets Store secret instead of holding a Worker secret. */
type OAuth = {worker: string; name: string; clientId: string; gh?: {repo: string; name: string}[]; store?: {id: string; name: string}};
export type RotationPlan = {env: Inventory['env']; targetDb: string; fresh: Fresh[]; oauth: OAuth[]};

function clientId(configs: Map<string, Config>, worker: string, key: string) {
  const value = (configs.get(worker) as Config & {vars?: Record<string, unknown>} | undefined)?.vars?.[key];
  // A UUID, or a named client such as aun-mcp-gateway.
  if (typeof value !== 'string' || !/^(?:[0-9a-f-]{36}|[a-z][a-z0-9-]{2,63})$/i.test(value)) {
    throw new Error('Missing configured OAuth client ID for ' + worker + '/' + key);
  }
  return value;
}

/**
 * The target ID for an ID read from the repository. A fresh plan reads the repository's configs, which hold the source
 * IDs until the config PRs merge and the target IDs afterwards; either resolves, anything the map does not know does not.
 */
export function targetId(map: IdMap, id: string | undefined) {
  if (!id) return undefined;
  if (Object.hasOwn(map.ids, id)) return map.ids[id];
  return Object.values(map.ids).includes(id) ? id : undefined;
}

/**
 * `fresh` (QA or stage brought up empty): the Auth database holds no client secret hash at all, so every confidential
 * client a consumer authenticates with is rotated, also the MCP gateway, whose secret a copied database kept.
 */
export function rotationPlan(root: string, inventory: Inventory, map: IdMap, {fresh: empty = false} = {}): RotationPlan {
  const env = inventory.env;
  const suffix = env === 'prod' ? '' : '-' + env;
  const planned = new Set(inventory.workers.map(worker => worker.name));
  const configs = new Map<string, Config>();
  for (const repo of ['AlUmmahNow', 'AlUmmahNowAuth']) {
    for (const {file, config} of configFiles(root, repo)) {
      for (const entry of selections(file, config).filter(entry => entry.env === env)) configs.set(entry.name, entry.config);
    }
  }
  const auth = 'al-ummah-now-auth' + suffix;
  const admin = 'al-ummah-now-auth-admin' + suffix;
  const adminApi = 'al-ummah-admin-api' + suffix;
  const fresh: Fresh[] = [auth, 'al-ummah-now-sites' + suffix, 'al-ummah-now-www' + suffix]
    .map(worker => ({worker, name: 'SESSION_SECRET'}));
  fresh.push({worker: 'al-ummah-now-cms' + suffix, name: 'BKND_JWT_SECRET'});
  if (env !== 'prod') {
    const name = 'TEST_PROMOTE_SECRET_' + env.toUpperCase();
    fresh.push({worker: auth, name: 'TEST_PROMOTE_SECRET', gh: [appRepo, authRepo].map(repo => ({repo, name}))});
  }
  const oauth: OAuth[] = [
    {worker: admin, name: 'ADMIN_CLIENT_SECRET', clientId: clientId(configs, admin, 'ADMIN_CLIENT_ID'),
      gh: env === 'qa' ? [{repo: authRepo, name: 'E2E_ADMIN_CLIENT_SECRET'}] : undefined},
    // Auth's QA E2E files moderation requests as admin-api's client (e2e/tests/admin/moderation-requests.spec.ts).
    {worker: adminApi, name: 'AUTH_MODERATION_CLIENT_SECRET', clientId: clientId(configs, adminApi, 'AUTH_MODERATION_CLIENT_ID'),
      gh: env === 'qa' ? [{repo: authRepo, name: 'E2E_MODERATION_CLIENT_SECRET'}] : undefined},
  ];
  if (empty) {
    if (env === 'prod') throw new Error('Production keeps its client secrets: it is never brought up empty');
    const mcp = 'al-ummah-now-mcp' + suffix;
    const sourceStore = inventory.resources.find(resource => resource.kind === 'store')?.id;
    const store = targetId(map, sourceStore);
    if (!store) throw new Error('Missing target Secrets Store for ' + env);
    oauth.push({worker: mcp, name: 'AGENT_MCP_CLIENT_SECRET', clientId: clientId(configs, mcp, 'AGENT_MCP_CLIENT_ID'),
      store: {id: store, name: 'mcp-gateway-client-secret' + suffix}});
  }
  if ([...fresh, ...oauth].some(entry => !planned.has(entry.worker))) {
    throw new Error('Fresh secret plan does not match scoped target Workers for ' + env);
  }
  const sourceDb = inventory.resources.find(resource => resource.kind === 'd1' && resource.name === 'al-ummah-now-d1' + suffix)?.id;
  const targetDb = targetId(map, sourceDb);
  if (!targetDb || Object.hasOwn(map.ids, targetDb) || !/^[0-9a-f-]{36}$/i.test(targetDb)) {
    throw new Error('Missing distinct target Auth database for ' + env);
  }
  return {env, targetDb, fresh, oauth};
}

type Run = (bin: string, args: string[], input?: string) => void;

/**
 * Values CI already holds for a GitHub-mirrored secret, keyed by the Actions secret name (`CF_MOVE_ADOPT_<NAME>`).
 * Writing an Actions secret needs a GitHub token with secrets write on both repositories (`CF_MOVE_GH_TOKEN`). When the
 * workflow hands the current value instead, the target Worker gets that value and GitHub is left as it is: QA and stage
 * keep their test credentials, and no token that can write secrets is needed.
 */
export type Adopted = Record<string, string>;
export const adoptPrefix = 'CF_MOVE_ADOPT_';

export function adoptedFromEnv(env: NodeJS.ProcessEnv = process.env): Adopted {
  const adopted: Adopted = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(adoptPrefix) || !value) continue;
    // A placeholder or a truncated paste is refused: every rotated value here is 32 random bytes.
    if (value.length < 32) throw new Error('The adopted value for ' + key.slice(adoptPrefix.length) + ' is too short to be a rotated secret');
    adopted[key.slice(adoptPrefix.length)] = value;
  }
  return adopted;
}

/** The one value every GitHub mirror of an entry agrees on, or undefined when CI handed none (then it is generated). */
function adoptedFor(entry: {gh?: {name: string}[]}, adopted: Adopted) {
  const names = [...new Set((entry.gh ?? []).map(gh => gh.name))];
  const values = names.map(name => adopted[name]);
  if (!values.length || values.every(value => value === undefined)) return undefined;
  if (values.some(value => value === undefined) || new Set(values).size !== 1) {
    throw new Error('Adopt every GitHub mirror of a secret with one value, or none: ' + names.join(', '));
  }
  return values[0];
}

/** Whether a plan still writes an Actions secret once the adopted values are used. */
export function writesActionsSecrets(plans: RotationPlan[], adopted: Adopted) {
  return plans.some(plan => [...plan.fresh, ...plan.oauth].some(entry => entry.gh?.length && adoptedFor(entry, adopted) === undefined));
}

/** `$pbkdf2-sha256$100000$<salt>$<hash>`: the format of hashClientSecret() in AlUmmahNowAuth's rotate-client-secret.ts. */
export function hashClientSecret(secret: string, salt = randomBytes(16)) {
  const hash = pbkdf2Sync(secret, salt, 100_000, 32, 'sha256');
  return `$pbkdf2-sha256$100000$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyClientSecret(secret: string, stored: string) {
  const parts = stored.split('$');
  if (parts.length !== 5 || parts[1] !== 'pbkdf2-sha256') return false;
  const expected = Buffer.from(parts[4], 'base64url');
  const actual = pbkdf2Sync(secret, Buffer.from(parts[3], 'base64url'), Number(parts[2]), expected.length, 'sha256');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * What rotate-client-secret.ts does with --grace 0, for a value CI already holds: the copied Auth database gets its
 * hash (the copied hash becomes the previous one, expired at once) and the Worker gets the value.
 */
async function adoptClientSecret(target: Cloudflare, plan: RotationPlan, entry: OAuth, secret: string, workerPath: string) {
  type Row = {id: string; enabled: number; client_secret_hash: string | null};
  const [client] = await d1Query(target, plan.targetDb, 'SELECT id, enabled, client_secret_hash FROM oauth_clients WHERE id = ?',
    [entry.clientId]) as Row[];
  if (!client) throw new Error('OAuth client of ' + entry.worker + '/' + entry.name + ' is not in the copied Auth database');
  if (!client.enabled) throw new Error('OAuth client of ' + entry.worker + '/' + entry.name + ' is disabled');
  const hash = hashClientSecret(secret);
  if (!verifyClientSecret(secret, hash)) throw new Error('Self-check of the adopted client secret hash failed');
  const now = Date.now();
  await d1Query(target, plan.targetDb, 'UPDATE oauth_clients SET client_secret_hash = ?, previous_secret_hash = ?, ' +
    'previous_secret_expires_at = ?, rotated_at = ?, updated_at = ? WHERE id = ? AND client_secret_hash IS ?',
  [hash, client.client_secret_hash, now, now, now, client.id, client.client_secret_hash]);
  const [after] = await d1Query(target, plan.targetDb, 'SELECT client_secret_hash FROM oauth_clients WHERE id = ?', [client.id]) as Row[];
  if (after?.client_secret_hash !== hash) throw new Error('The adopted client secret hash did not apply for ' + entry.worker + '/' + entry.name);
  await target.write('PUT', workerPath + '/secrets', {name: entry.name, text: secret, type: 'secret_text'});
}

export async function rotatePlainSecrets(target: Cloudflare, plan: RotationPlan, run: Run, generate = () => randomBytes(32).toString('hex'),
  adopted: Adopted = {}) {
  const path = (script: string) => target.account + '/workers/scripts/' + segment(script);
  // Checked before anything is written: an adopted value must cover every mirror of its secret.
  for (const entry of [...plan.fresh, ...plan.oauth]) adoptedFor(entry, adopted);
  // A Secrets Store consumer needs no Worker to exist: the secret is bound by name when the Worker deploys.
  for (const worker of new Set([...plan.fresh, ...plan.oauth.filter(entry => !entry.store)].map(entry => entry.worker))) {
    // Probe every target before creating credentials. A missing script needs
    // the account's route-free bootstrap before its secret can be seeded.
    await target.get(path(worker) + '/settings');
  }
  for (const entry of plan.fresh) {
    const kept = adoptedFor(entry, adopted);
    const text = kept ?? generate();
    await target.write('PUT', path(entry.worker) + '/secrets', {name: entry.name, text, type: 'secret_text'});
    if (kept === undefined) for (const gh of entry.gh ?? []) run('gh', ['secret', 'set', gh.name, '--repo', gh.repo], text);
  }
  for (const entry of plan.oauth) {
    const kept = adoptedFor(entry, adopted);
    if (kept !== undefined) {
      await adoptClientSecret(target, plan, entry, kept, path(entry.worker));
      continue;
    }
    const flags = [
      '--db', plan.targetDb, '--client', entry.clientId, '--grace', '0',
      ...(entry.store ? ['--store-secret', entry.store.id + ':' + entry.store.name] : ['--worker', entry.worker + ':' + entry.name]),
    ];
    for (const gh of entry.gh ?? []) flags.push('--gh-secret', gh.repo + ':' + gh.name);
    run('node', ['--experimental-strip-types', '--no-warnings', 'scripts/release/rotate-client-secret.ts', ...flags]);
  }
}

export function rotationCommand(root: string, target: Cloudflare, token: string, ghToken: string): Run {
  if (!token || !ghToken) throw new Error('Target Cloudflare and GitHub credentials are required for plain-secret rotation');
  return (bin, args, input) => {
    const result = spawnSync(bin, args, {
      cwd: join(root, 'AlUmmahNowAuth'),
      env: {...process.env, CLOUDFLARE_ACCOUNT_ID: target.id, CLOUDFLARE_API_TOKEN: token, GH_TOKEN: ghToken},
      input, stdio: ['pipe', 'ignore', 'ignore'],
    });
    if (result.status !== 0) throw new Error('Fresh plain-secret rotation command failed: ' + (bin === 'gh' ? 'GitHub secret update' : 'OAuth client rotation'));
  };
}
