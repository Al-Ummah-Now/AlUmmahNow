import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Cloudflare, segment } from './cloudflare.ts';
import { configFiles, selections, type Config, type Inventory } from './inventory.ts';
import type { IdMap } from './provision.ts';

const appRepo = 'Al-Ummah-Now/AlUmmahNow';
const authRepo = appRepo + 'Auth';
type Fresh = {worker: string; name: string; gh?: {repo: string; name: string}[]};
type OAuth = {worker: string; name: string; clientId: string; gh?: {repo: string; name: string}[]};
export type RotationPlan = {env: Inventory['env']; targetDb: string; fresh: Fresh[]; oauth: OAuth[]};

function clientId(configs: Map<string, Config>, worker: string, key: string) {
  const value = (configs.get(worker) as Config & {vars?: Record<string, unknown>} | undefined)?.vars?.[key];
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) {
    throw new Error('Missing configured OAuth client ID for ' + worker + '/' + key);
  }
  return value;
}

export function rotationPlan(root: string, inventory: Inventory, map: IdMap): RotationPlan {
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
    {worker: adminApi, name: 'AUTH_MODERATION_CLIENT_SECRET', clientId: clientId(configs, adminApi, 'AUTH_MODERATION_CLIENT_ID')},
  ];
  if ([...fresh, ...oauth].some(entry => !planned.has(entry.worker))) {
    throw new Error('Fresh secret plan does not match scoped target Workers for ' + env);
  }
  const sourceDb = inventory.resources.find(resource => resource.kind === 'd1' && resource.name === 'al-ummah-now-d1' + suffix)?.id;
  const targetDb = sourceDb && map.ids[sourceDb];
  if (!targetDb || sourceDb === targetDb || !/^[0-9a-f-]{36}$/i.test(targetDb)) {
    throw new Error('Missing distinct target Auth database for ' + env);
  }
  return {env, targetDb, fresh, oauth};
}

type Run = (bin: string, args: string[], input?: string) => void;

export async function rotatePlainSecrets(target: Cloudflare, plan: RotationPlan, run: Run, generate = () => randomBytes(32).toString('hex')) {
  const path = (script: string) => target.account + '/workers/scripts/' + segment(script);
  for (const worker of new Set([...plan.fresh, ...plan.oauth].map(entry => entry.worker))) {
    // Probe every target before creating credentials. A missing script needs
    // the account's route-free bootstrap before its secret can be seeded.
    await target.get(path(worker) + '/settings');
  }
  for (const entry of plan.fresh) {
    const text = generate();
    await target.write('PUT', path(entry.worker) + '/secrets', {name: entry.name, text, type: 'secret_text'});
    for (const gh of entry.gh ?? []) run('gh', ['secret', 'set', gh.name, '--repo', gh.repo], text);
  }
  for (const entry of plan.oauth) {
    const flags = [
      '--db', plan.targetDb, '--client', entry.clientId, '--grace', '0',
      '--worker', entry.worker + ':' + entry.name,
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
