import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import { actionsMask } from './copy.ts';
import { readJson, writeJson } from './files.ts';
import type { Environment, Inventory } from './inventory.ts';
import { ensureSubdomain, type Side } from './relay.ts';

// The freeze calls two internal endpoints with the environment's internal API key (comms counter drain and the
// Admin Errors DLQ report). The key lives in the Secrets Store. Instead of asking for a copy of it, the step deploys
// a temporary proxy Worker bound to that store entry, which adds the header itself and forwards only those calls.
// The Worker is deleted when the step ends; proxy/pending.json lets the workflow's always() step delete it if the
// process died. CF_MOVE_INTERNAL_API_KEY_<ENV> stays an optional override that skips the proxy.

const workerModule = fileURLToPath(new URL('./proxy-worker.mjs', import.meta.url));
export const proxyPendingPath = (directory: string, env: string) => join(directory, 'proxy', 'pending-' + env + '.json');
type Pending = {script: string; account: string};

export function internalKeyName(env: Environment) {
  return env === 'prod' ? 'internal-api-key' : 'internal-api-key-' + env;
}

function hostFor(prefix: string, env: Environment) {
  return prefix + (env === 'prod' ? '' : '.' + env) + '.alummahnow.net';
}

export function proxyAllow(env: Environment) {
  return [
    {host: hostFor('realtime', env), path: '^/internal/counter-drain/[a-f0-9]{64}$', methods: ['GET', 'POST'], service: 'COMMS'},
    {host: hostFor('admin.api', env), path: '^/internal/errors$', methods: ['POST'], service: 'ADMIN_API'},
  ];
}

/**
 * The source Workers behind the two allowlisted hosts. The proxy calls them through service bindings, not their
 * public hostnames, which stop answering once the registrar move takes the source zone off the edge.
 */
export function proxyServices(inventory: Inventory) {
  const find = (binding: string, pattern: RegExp) => {
    const worker = inventory.workers.find(item => pattern.test(item.name));
    return worker ? [{binding, service: worker.name}] : [];
  };
  return [...find('COMMS', /^al-ummah-now-comms(?:-qa|-stage)?$/), ...find('ADMIN_API', /^al-ummah-admin-api(?:-qa|-stage)?$/)];
}

export type InternalAccess = {request: typeof fetch; key: string; close(): Promise<void>};

export async function internalAccess(directory: string, source: Cloudflare, inventory: Inventory, store: string, run: string,
  wrangler: (side: Side, args: string[]) => void, post = fetch, delay = sleep): Promise<InternalAccess> {
  const override = process.env['CF_MOVE_INTERNAL_API_KEY_' + inventory.env.toUpperCase()];
  if (override) return {request: fetch, key: override, close: async () => {}};
  const name = internalKeyName(inventory.env);
  if (!inventory.workers.some(worker => worker.storeSecrets.includes(name))) {
    throw new Error('The inventory has no Secrets Store binding for ' + name);
  }
  if (existsSync(proxyPendingPath(directory, inventory.env))) throw new Error('A previous proxy Worker was left behind. Run the cleanup first.');
  const script = ('cf-move-proxy-' + run.toLowerCase().replace(/[^a-z0-9-]/g, '-')).slice(0, 54);
  const bearer = randomBytes(32).toString('hex');
  actionsMask(bearer);
  const work = mkdtempSync(join(tmpdir(), 'cf-move-proxy-'));
  const config = join(work, 'wrangler.json');
  const close = async () => {
    try {
      await cleanupProxy(directory, source, wrangler, inventory.env);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }
  };
  try {
    writeFileSync(config, JSON.stringify({
      name: script, main: 'proxy-worker.mjs', compatibility_date: '2025-04-12', account_id: source.id,
      workers_dev: true, preview_urls: false, logpush: false, observability: {enabled: false},
      secrets_store_secrets: [{binding: 'INTERNAL_KEY', store_id: store, secret_name: name}],
      services: proxyServices(inventory),
      vars: {PROXY_ALLOW: JSON.stringify(proxyAllow(inventory.env))},
    }), {mode: 0o600});
    copyFileSync(workerModule, join(work, 'proxy-worker.mjs'));
    mkdirSync(join(directory, 'proxy'), {recursive: true, mode: 0o700});
    writeJson(proxyPendingPath(directory, inventory.env), {script, account: source.id} satisfies Pending);
    wrangler('source', ['deploy', '--config', config]);
    const bulk = join(work, 'secrets.json');
    try {
      writeFileSync(bulk, JSON.stringify({RELAY_AUTH: bearer}), {mode: 0o600, flag: 'wx'});
      wrangler('source', ['secret', 'bulk', bulk, '--name', script, '--config', config]);
    } finally {
      rmSync(bulk, {force: true});
    }
    const {subdomain} = await ensureSubdomain(source);
    const base = `https://${script}.${subdomain}.workers.dev/forward`;
    const request = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init.body === 'string' ? init.body : undefined;
      for (let attempt = 0; ; attempt++) {
        const reply = await post(base, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
          headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'},
          body: JSON.stringify({url, method: init.method ?? 'GET', body}),
        }).catch(() => undefined);
        const data = reply?.ok ? await reply.json().catch(() => null) as {status?: number; body?: unknown} | null : null;
        if (data && Number.isInteger(data.status)) {
          return new Response(data.body === null || data.body === undefined ? null : JSON.stringify(data.body), {status: data.status});
        }
        await reply?.body?.cancel();
        // A fresh workers.dev script takes a moment to reach every edge.
        if (attempt >= 60 || (reply && reply.status !== 404 && reply.status < 500 && reply.status !== 401)) {
          throw new Error('Internal API proxy call failed (HTTP ' + (reply?.status ?? 'none') + ')');
        }
        await delay(5_000);
      }
    }) as typeof fetch;
    return {request, key: 'via-proxy', close};
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

/** Deletes the proxy Worker recorded for `env`, or for every environment when none is given. */
export async function cleanupProxy(directory: string, source: Cloudflare, wrangler: (side: Side, args: string[]) => void, env?: string) {
  const folder = join(directory, 'proxy');
  const paths = env ? [proxyPendingPath(directory, env)]
    : existsSync(folder) ? readdirSync(folder).filter(name => /^pending-[a-z]+\.json$/.test(name)).map(name => join(folder, name)) : [];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const {script, account} = readJson<Pending>(path);
    if (account !== source.id) throw new Error('Proxy cleanup record belongs to another account');
    try {
      wrangler('source', ['delete', script, '--force']);
    } catch {
      const exists = await source.optional(source.account + '/workers/scripts/' + segment(script) + '/settings').catch(() => true);
      if (exists) throw new Error('Could not delete proxy Worker ' + script + '. Remove it in the dashboard.');
    }
    rmSync(path, {force: true});
  }
}
