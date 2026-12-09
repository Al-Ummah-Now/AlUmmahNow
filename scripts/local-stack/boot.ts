/**
 * Boots the local E2E stack (docs/testing/LOCAL-STACK.md) in one Miniflare instance:
 *
 *   node --experimental-strip-types --no-warnings scripts/local-stack/boot.ts [--only a,b] [--check]
 *
 * 1. generates a local-only wrangler config per worker (configs.ts) next to its app
 *    (`wrangler.local-stack.json`, gitignored), so relative paths keep working;
 * 2. bundles each worker with `wrangler deploy --dry-run --outdir` (no Cloudflare call);
 * 3. starts every worker in ONE Miniflare: shared queues, Durable Objects, D1, R2, KV and Secrets
 *    Store, each worker on its own port; persisted state is fresh on every boot;
 * 4. applies every D1 migration (and the Auth repo's openauth migrations), fills the Secrets Store
 *    with local values, points the OAuth clients' redirect URIs at localhost;
 * 5. health-checks every port and writes `.local-stack/stack.json` (URLs, timings).
 *
 * `--check` stops the stack after the health check (CI boot timing); otherwise it runs until
 * SIGINT/SIGTERM. `--only` boots a subset (local debugging).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { parseJsonc } from '../release/jsonc.ts';
import { localConfig, localRedirectUris, type Json } from './configs.ts';
import { appDir, AUTH_DIR, CMS_DIR, WWW_DIR, HOST, LOCAL_CLIENT_SECRETS, localSecret, PORTS, PROD_HOST_TO_LOCAL, ROOT, STATE_DIR, url, WORKERS, type StackWorker } from './stack.ts';
import { outboundHandler } from './outbound.ts';
import { fakeStateContaining, registerFakes, setStackHooks, setStackR2, setStackSql, StackR2BadRequest, startFakeCdn } from './fake-external.ts';
import { startBrowserProxy } from './browser-proxy.ts';
import { assetsHandler } from './assets.ts';
import { assetsFirstEntry } from './entry.ts';

const LOCAL_CONFIG = 'wrangler.local-stack.json';
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const only = option('--only')?.split(',').map((s) => s.trim()).filter(Boolean);

const log = (msg: string) => process.stderr.write(`[local-stack] ${msg}\n`);
const timings: Record<string, number> = {};
async function timed<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const start = Date.now();
  try {
    return await fn();
  } finally {
    timings[label] = Date.now() - start;
    log(`${label}: ${((Date.now() - start) / 1000).toFixed(1)} s`);
  }
}

/** wrangler (and its miniflare) from this repo's install: apps/api-videos depends on it. */
const requireFromApi = createRequire(join(ROOT, 'apps/api-videos/package.json'));
const WRANGLER_PKG = requireFromApi.resolve('wrangler/package.json');
const wrangler = requireFromApi('wrangler') as {
  unstable_getMiniflareWorkerOptions: (configPath: string) => { workerOptions: Json };
  unstable_splitSqlQuery: (sql: string) => string[];
};
const miniflareModule = createRequire(WRANGLER_PKG)('miniflare') as {
  Miniflare: new (opts: Json) => MiniflareInstance;
  Log: new (level?: number) => { logWithLevel(level: number, message: string): void };
  LogLevel: { WARN: number; INFO: number };
  /** The newest compatibility date the installed workerd supports. */
  supportedCompatibilityDate?: string;
};
const { Miniflare } = miniflareModule;

/**
 * Miniflare's own log, kept in the stack log: its warnings and errors (a queue batch whose dispatch
 * threw, a message retried, dead-lettered or dropped) and one line per queue batch
 * ("QUEUE <name> acked/total (ms)"). Request lines and the rest stay out (the browser proxy and the
 * workers log those). Without it a queue message that never reached its consumer left no trace (#1128).
 * Workers' own console output does not go through this (Miniflare pipes it straight to stdout).
 */
function stackMiniflareLog(): unknown {
  const { Log, LogLevel } = miniflareModule;
  class StackLog extends Log {
    logWithLevel(level: number, message: string): void {
      if (level <= LogLevel.WARN || /QUEUE|queue "/.test(message)) super.logWithLevel(level, message);
    }
  }
  return new StackLog(LogLevel.INFO);
}

interface MiniflareInstance {
  ready: Promise<URL>;
  getR2Bucket(binding: string, worker?: string): Promise<{
    list(o?: { cursor?: string; limit?: number }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
    get(key: string): Promise<{ text(): Promise<string> } | null>;
  }>;
  getKVNamespace(binding: string, worker?: string): Promise<{
    list(o?: { cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
  }>;
  getWorker(name?: string): Promise<{ scheduled(o: { cron: string; scheduledTime?: Date }): Promise<{ outcome: string; noRetry: boolean }> }>;
  getQueueProducer(binding: string, worker?: string): Promise<{ send(body: unknown): Promise<void> }>;
  dispose(): Promise<void>;
  getD1Database(binding: string, worker?: string): Promise<D1>;
  getR2Bucket(binding: string, worker?: string): Promise<R2>;
  getSecretsStoreSecretAPI(binding: string, worker?: string): Promise<() => { create(value: string): Promise<string> }>;
}
interface R2 {
  list(o?: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<void>;
}
interface D1 {
  prepare(sql: string): { bind(...v: unknown[]): { run(): Promise<unknown> }; run(): Promise<unknown>; all<T>(): Promise<{ results: T[] }> };
}

/** The wrangler CLI that bundles a worker: the worker's own repo install when it has one. */
function wranglerBin(worker: StackWorker): string {
  for (const base of [join(appDir(worker), 'package.json'), join(AUTH_DIR, 'package.json'), WRANGLER_PKG]) {
    try {
      const pkg = createRequire(base).resolve('wrangler/package.json');
      return join(pkg, '..', 'bin', 'wrangler.js');
    } catch {
      /* next */
    }
  }
  return join(WRANGLER_PKG, '..', 'bin', 'wrangler.js');
}

function readConfig(worker: StackWorker): Json {
  return parseJsonc(readFileSync(join(appDir(worker), worker.config), 'utf8')) as Json;
}

interface Prepared {
  worker: StackWorker;
  name: string;
  configPath: string;
  outDir: string;
  raw: Json;
  local: ReturnType<typeof localConfig>;
}

function selectWorkers(): StackWorker[] {
  const chosen: StackWorker[] = [];
  for (const worker of WORKERS) {
    if (only && !only.includes(worker.app)) continue;
    if (!existsSync(join(appDir(worker), worker.config))) {
      const hint = worker.repo === 'auth' ? ' (fetch the Auth bundle: fetch-auth.ts)' : worker.repo !== 'videos' ? ` (optional: fetch-auth.ts --repo ${worker.repo})` : '';
      log(`skip ${worker.app}: ${relative(ROOT, join(appDir(worker), worker.config))} not found${hint}`);
      continue;
    }
    if (worker.requires && !existsSync(join(appDir(worker), worker.requires))) {
      log(`skip ${worker.app}: not built (${worker.requires} missing)`);
      continue;
    }
    chosen.push(worker);
  }
  // Without the CMS the processor's scholar reference outbox stays off (nothing to call)
  if (!chosen.some((w) => w.app === 'cms')) {
    for (const w of chosen) if (w.app === 'processor') w.vars = { ...w.vars, CMS_INTERNAL_URL: '' };
  }
  return chosen;
}

function prepare(workers: StackWorker[]): Prepared[] {
  const raws = workers.map((w) => ({ worker: w, raw: readConfig(w) }));
  const names = new Set(raws.map((r) => String(r.raw.name)));
  return raws.map(({ worker, raw }) => {
    const local = localConfig(raw, worker, names);
    // A sibling repo (CMS, www) may set a compatibility date newer than this repo's workerd knows:
    // run it on the newest the runtime supports instead of failing the whole stack
    const newest = miniflareModule.supportedCompatibilityDate;
    const date = local.config.compatibility_date;
    if (newest && typeof date === 'string' && date > newest) {
      local.config.compatibility_date = newest;
      log(`${worker.app}: compatibility_date ${date} → ${newest} (the installed workerd's newest)`);
    }
    const configPath = join(appDir(worker), LOCAL_CONFIG);
    writeFileSync(configPath, `${JSON.stringify(local.config, null, 2)}\n`);
    for (const d of local.dropped) log(`${worker.app}: dropped ${d}`);
    return { worker, name: String(raw.name), configPath, outDir: join(STATE_DIR, 'bundles', worker.app), raw, local };
  });
}

/**
 * A released Auth bundle (fetch-auth.ts: the Auth repo's local-stack.tar.gz) ships its workers
 * prebuilt under bundles/<app>: those are used as they are, nothing of that repo is built here.
 */
function prebuilt(p: Prepared): string | null {
  const root = p.worker.repo === 'auth' ? AUTH_DIR : p.worker.repo === 'cms' ? CMS_DIR : p.worker.repo === 'www' ? WWW_DIR : null;
  if (!root) return null;
  const dir = join(root, 'bundles', p.worker.app);
  return existsSync(join(dir, 'index.js')) ? dir : null;
}

function bundle(p: Prepared): void {
  const ready = prebuilt(p);
  if (ready) {
    p.outDir = ready;
    return;
  }
  rmSync(p.outDir, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [wranglerBin(p.worker), 'deploy', '--dry-run', '--outdir', p.outDir, '-c', LOCAL_CONFIG], {
    cwd: appDir(p.worker),
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_API_TOKEN: '', CI: process.env.CI ?? '' },
  });
  if (result.status !== 0) {
    throw new Error(`bundling ${p.worker.app} failed:\n${result.stdout}\n${result.stderr}`);
  }
}

/** Module type by extension, as wrangler uploads them (anything else is not a module). */
const MODULE_TYPES: [RegExp, string][] = [
  [/\.(m?js)$/, 'ESModule'],
  [/\.cjs$/, 'CommonJS'],
  [/\.wasm$/, 'CompiledWasm'],
  [/\.(txt|html|sql)$/, 'Text'],
  [/\.bin$/, 'Data'],
];

/** Every module wrangler emitted, entry first (an explicit list: Miniflare does not walk imports, so node: built-ins stay runtime imports). */
function bundleModules(outDir: string): { type: string; path: string }[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!entry.name.endsWith('.map') && entry.name !== 'README.md' && entry.name !== '__local_stack_entry.mjs') files.push(path);
    }
  };
  walk(outDir);
  const entry = ['index.js', 'worker.js'].map((f) => join(outDir, f)).find((f) => files.includes(f));
  if (!entry) throw new Error(`no bundle in ${outDir} (${files.join(', ') || 'empty'})`);
  return [entry, ...files.filter((f) => f !== entry)].flatMap((path) => {
    const type = MODULE_TYPES.find(([re]) => re.test(path))?.[1];
    return type ? [{ type, path }] : [];
  });
}

/**
 * workerd treats every named export of the entry module as an entrypoint and refuses one that is
 * not a handler (api-videos exports a cron string). The deployed runtime ignores those, so the
 * local entry re-exports only the default handler and the Durable Object classes this worker hosts.
 */
function writeEntry(p: Prepared, modules: { type: string; path: string }[]): { type: string; path: string }[] {
  const dos = ((p.local.config.durable_objects as { bindings?: Json[] } | undefined)?.bindings ?? [])
    .filter((b) => !b.script_name)
    .map((b) => String(b.class_name));
  const classes = [...new Set(dos)];
  const entryPath = join(p.outDir, '__local_stack_entry.mjs');
  const target = `./${relative(p.outDir, modules[0].path)}`;
  const reexports = classes.length ? [`export { ${classes.join(', ')} } from ${JSON.stringify(target)};`] : [];
  const assets = p.local.config.assets as { binding?: string; run_worker_first?: boolean | string[] } | undefined;
  const lines = assets?.binding && assets.run_worker_first !== true
    ? [assetsFirstEntry(target, assets.binding, Array.isArray(assets.run_worker_first) ? assets.run_worker_first : []), ...reexports]
    : [`export { default } from ${JSON.stringify(target)};`, ...reexports];
  writeFileSync(entryPath, `${lines.join('\n')}\n`);
  return [{ type: 'ESModule', path: entryPath }, ...modules];
}

function workerOptions(p: Prepared): Json {
  const { workerOptions: options } = wrangler.unstable_getMiniflareWorkerOptions(p.configPath);
  // Static assets from Node, per worker: Miniflare's assets services share one storage service
  // between workers, so a second app's assets answer 500 (assets.ts)
  const { assets, ...rest } = options as Json & { assets?: { directory: string; binding?: string } };
  const serviceBindings = { ...((rest.serviceBindings as Json | undefined) ?? {}) };
  if (assets?.binding) serviceBindings[assets.binding] = assetsHandler(assets.directory);
  return {
    ...rest,
    serviceBindings,
    name: p.name,
    modulesRoot: p.outDir,
    modules: writeEntry(p, bundleModules(p.outDir)),
    unsafeDirectSockets: [{ host: '127.0.0.1', port: PORTS[p.worker.app] }],
    outboundService: outboundHandler,
  };
}

/** Every D1 database (by id) with its migration dirs, auth's openauth migrations first. */
function migrationPlan(prepared: Prepared[]): { worker: string; binding: string; label: string; dirs: string[] }[] {
  const plan = new Map<string, { worker: string; binding: string; label: string; dirs: string[] }>();
  for (const p of prepared) {
    for (const db of (p.local.config.d1_databases as Json[] | undefined) ?? []) {
      const id = String(db.database_id ?? db.database_name);
      const entry = plan.get(id) ?? { worker: p.name, binding: String(db.binding), label: String(db.database_name ?? id), dirs: [] };
      if (db.migrations_dir) {
        if (p.worker.app === 'auth') {
          const openauth = join(appDir(p.worker), 'node_modules/@al-ummah-now/openauth/src/migrations');
          if (existsSync(openauth)) entry.dirs.unshift(openauth);
          else log('auth: @al-ummah-now/openauth migrations not found (install the Auth repo)');
          entry.worker = p.name;
          entry.binding = String(db.binding);
        }
        const dir = join(appDir(p.worker), String(db.migrations_dir));
        // A worker may name a migrations dir it does not ship (the Auth admin build's generated
        // wrangler.json; its AUTH_DB is migrated by the auth worker): nothing to apply there
        if (!existsSync(dir)) log(`${p.name}: no migrations at ${dir}, skipped (${db.binding})`);
        else if (!entry.dirs.includes(dir)) entry.dirs.push(dir);
      }
      plan.set(id, entry);
    }
  }
  return [...plan.values()].filter((e) => e.dirs.length > 0);
}

async function migrate(mf: MiniflareInstance, prepared: Prepared[]): Promise<void> {
  for (const entry of migrationPlan(prepared)) {
    const db = await mf.getD1Database(entry.binding, entry.worker);
    let count = 0;
    for (const dir of entry.dirs) {
      const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
      for (const file of files) {
        const statements = wrangler.unstable_splitSqlQuery(readFileSync(join(dir, file), 'utf8'));
        for (const sql of statements) {
          try {
            await db.prepare(sql).run();
          } catch (error) {
            throw new Error(`${entry.label}: ${relative(ROOT, join(dir, file))} failed: ${(error as Error).message}\n${sql.slice(0, 300)}`);
          }
        }
        count++;
      }
    }
    log(`migrated ${entry.label} (${count} files)`);
  }
}

async function fillSecrets(mf: MiniflareInstance, prepared: Prepared[]): Promise<void> {
  const done = new Set<string>();
  for (const p of prepared) {
    for (const s of p.local.secrets) {
      const key = `${s.storeId}/${s.secretName}`;
      if (done.has(key)) continue;
      const api = await mf.getSecretsStoreSecretAPI(s.binding, p.name);
      await api().create(localSecret(s.binding, s.secretName));
      done.add(key);
    }
  }
  log(`secrets store: ${done.size} local values`);
}

/** Every OAuth client's redirect URIs point at the local apps (deployed hosts rewritten, unknown dropped). */
async function localClients(mf: MiniflareInstance, prepared: Prepared[]): Promise<void> {
  const auth = prepared.find((p) => p.worker.app === 'auth');
  if (!auth) return;
  const db = await mf.getD1Database('AUTH_DB', auth.name);
  const { results } = await db.prepare('SELECT id, redirect_uris FROM oauth_clients').all<{ id: string; redirect_uris: string | null }>();
  for (const row of results) {
    let uris: string[] = [];
    try {
      uris = JSON.parse(row.redirect_uris ?? '[]') as string[];
    } catch {
      continue;
    }
    const local = localRedirectUris(uris, PROD_HOST_TO_LOCAL);
    await db.prepare('UPDATE oauth_clients SET redirect_uris = ? WHERE id = ?').bind(JSON.stringify(local), row.id).run();
  }
  log(`auth: ${results.length} OAuth clients point at localhost`);
  for (const [id, secret] of Object.entries(LOCAL_CLIENT_SECRETS)) {
    const res = (await db.prepare('UPDATE oauth_clients SET client_secret_hash = ? WHERE id = ?').bind(await hashClientSecret(secret), id).run()) as { meta?: { changes?: number } };
    log(`auth: client ${id} ${res.meta?.changes ? 'has its local secret' : 'is not registered (skipped)'}`);
  }
}

/**
 * openauth's client secret hash ($pbkdf2-sha256$<iterations>$<salt>$<hash>, base64url), as the Auth
 * repo's rotate-client-secret.ts writes it.
 */
export async function hashClientSecret(secret: string, salt = crypto.getRandomValues(new Uint8Array(16)), iterations = 100_000): Promise<string> {
  const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256));
  return `$pbkdf2-sha256$${iterations}$${b64url(salt)}$${b64url(bits)}`;
}

interface Hit { store: string; location: string; sample: string }

/** Retries a read on Miniflare's SQLite when a concurrent erasure/cron write briefly holds the lock (#1520). */
async function retrySqliteBusy<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt >= 6 || !/SQLITE_BUSY|database is locked/i.test(msg)) throw error;
      await new Promise((r) => setTimeout(r, 100 * attempt));
    }
  }
}

/**
 * Everything in the stack that still holds `marker` (the run id) or the id of a run user (an
 * auth user whose email starts with e2e+<marker>): every D1 table, every R2 object (bodies up to
 * 256 KB), every KV key and value, the fake Bunny and image store. The seed never matches.
 */
export async function scanLeftovers(mf: MiniflareInstance, prepared: Prepared[], marker: string, recordedIds: string[] = [], limit = 300): Promise<{ marker: string; runUserIds: string[]; hits: Hit[]; truncated: boolean }> {
  const hits: Hit[] = [];
  const MAX = Math.min(Math.max(limit, 1), 20_000);
  // A full dump (limit > 300) keeps more of each hit, to tell what the row holds
  const keep = MAX > 300 ? 2000 : 200;
  const add = (hit: Hit) => {
    if (hits.length < MAX) hits.push({ ...hit, sample: hit.sample.slice(0, keep) });
  };
  const auth = prepared.find((p) => p.worker.app === 'auth');
  const runUserIds: string[] = [...recordedIds];
  if (auth) {
    const db = await mf.getD1Database('AUTH_DB', auth.name);
    const { results } = await retrySqliteBusy(() =>
      db.prepare("SELECT id FROM users WHERE email LIKE 'e2e+' || ? || '%'").bind(marker).all<{ id: string }>(),
    );
    for (const { id } of results) if (!runUserIds.includes(id)) runUserIds.push(id);
  }
  const needles = [marker, ...runUserIds];
  const holds = (text: string) => needles.some((n) => text.includes(n));

  const seen = new Set<string>();
  for (const p of prepared) {
    for (const d of (p.local.config.d1_databases as Json[] | undefined) ?? []) {
      const id = `d1:${String(d.database_id ?? d.database_name)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const db = await mf.getD1Database(String(d.binding), p.name);
      const tables = (await retrySqliteBusy(() =>
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '%_fts%'").all<{ name: string }>(),
      )).results;
      for (const { name } of tables) {
        const rows = (await retrySqliteBusy(() =>
          db.prepare(`SELECT * FROM "${name.replace(/"/g, '')}"`).all<Record<string, unknown>>(),
        )).results;
        for (const row of rows) {
          const text = JSON.stringify(row);
          if (holds(text)) add({ store: `d1:${String(d.database_name)}`, location: name, sample: text });
        }
      }
    }
    for (const b of (p.local.config.r2_buckets as Json[] | undefined) ?? []) {
      const id = `r2:${String(b.bucket_name)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const bucket = await mf.getR2Bucket(String(b.binding), p.name);
      let cursor: string | undefined;
      do {
        const page = await retrySqliteBusy(() => bucket.list({ cursor, limit: 1000 }));
        for (const object of page.objects) {
          if (holds(object.key)) add({ store: id, location: object.key, sample: object.key });
          else if (object.size <= 256 * 1024) {
            let text = '';
            try {
              const obj = await retrySqliteBusy(() => bucket.get(object.key));
              if (obj === null) continue;
              text = await obj.text();
            } catch (error) {
              // Concurrent purge/erasure can unlink an R2 blob between list() and get()/text() (#1520).
              // Only skip when head() resolves to null (key actually gone); propagate real errors.
              const head = await retrySqliteBusy(() => bucket.head(object.key));
              if (head === null) continue;
              throw error;
            }
            if (holds(text)) add({ store: id, location: object.key, sample: text });
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
    for (const k of (p.local.config.kv_namespaces as Json[] | undefined) ?? []) {
      const id = `kv:${String(k.id ?? k.binding)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const kv = await mf.getKVNamespace(String(k.binding), p.name);
      let cursor: string | undefined;
      do {
        const page = await retrySqliteBusy(() => kv.list({ cursor }));
        for (const { name } of page.keys) {
          if (holds(name)) add({ store: `kv:${String(k.binding)}`, location: name, sample: name });
          else {
            let value: string | null;
            try {
              value = await retrySqliteBusy(() => kv.get(name));
            } catch (error) {
              // Concurrent delete between list() and get() can drop the blob before read (#1520).
              // Only skip when a follow-up get() resolves to null; propagate real errors.
              const check = await retrySqliteBusy(() => kv.get(name));
              if (check === null) continue;
              throw error;
            }
            if (value === null) continue;
            if (holds(value)) add({ store: `kv:${String(k.binding)}`, location: name, sample: value });
          }
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
    }
  }
  for (const hit of fakeStateContaining(needles)) add(hit);
  return { marker, runUserIds, hits, truncated: hits.length >= MAX };
}

async function health(prepared: Prepared[]): Promise<Record<string, number>> {
  const statuses: Record<string, number> = {};
  const deadline = Date.now() + 120_000;
  for (const p of prepared) {
    const target = `http://127.0.0.1:${PORTS[p.worker.app]}/`;
    for (;;) {
      try {
        const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(30_000) });
        statuses[p.worker.app] = res.status;
        if (res.status < 500) break;
      } catch {
        statuses[p.worker.app] = 0;
      }
      if (Date.now() > deadline) throw new Error(`${p.worker.app} unhealthy at ${target} (status ${statuses[p.worker.app]})`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return statuses;
}

async function main(): Promise<void> {
  const started = Date.now();
  const persist = join(STATE_DIR, 'state');
  // stack.json means "ready": never leave the previous boot's
  rmSync(join(STATE_DIR, 'stack.json'), { force: true });
  rmSync(persist, { recursive: true, force: true });
  mkdirSync(persist, { recursive: true });

  const workers = selectWorkers();
  if (workers.length === 0) throw new Error('no workers to boot');
  const prepared = await timed('configs', () => prepare(workers));
  await timed('bundle', async () => {
    for (const p of prepared) await timed(`bundle ${p.worker.app}`, () => bundle(p));
  });
  const options = prepared.map(workerOptions);

  registerFakes();
  const stopCdn = await timed('fake cdn', () => startFakeCdn());
  const stopProxy = await timed('browser proxy', () => startBrowserProxy());
  const mf = await timed('miniflare', async () => {
    const instance = new Miniflare({ workers: options, defaultPersistRoot: persist, log: stackMiniflareLog() as Json[string] });
    await instance.ready;
    return instance;
  });
  const stop = async () => {
    log('stopping');
    await mf.dispose();
    await stopCdn();
    await stopProxy();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await timed('migrations', () => migrate(mf, prepared));
  const databases = new Map<string, { binding: string; worker: string }>();
  for (const p of prepared) for (const db of (p.local.config.d1_databases as Json[] | undefined) ?? []) if (!databases.has(String(db.database_name))) databases.set(String(db.database_name), { binding: String(db.binding), worker: p.name });
  setStackSql(async (name, sql) => {
    const target = databases.get(name);
    if (!target) throw new Error(`no database ${name} (${[...databases.keys()].join(', ')})`);
    const db = await mf.getD1Database(target.binding, target.worker);
    return (await db.prepare(sql).all<unknown>()).results;
  });
  const buckets = new Map<string, { binding: string; worker: string }>();
  for (const p of prepared) for (const b of (p.local.config.r2_buckets as Json[] | undefined) ?? []) if (!buckets.has(String(b.bucket_name))) buckets.set(String(b.bucket_name), { binding: String(b.binding), worker: p.name });
  setStackR2(async (name, key, method, body) => {
    const target = buckets.get(name);
    if (!target) throw new StackR2BadRequest(`no bucket ${name} (${[...buckets.keys()].join(', ')})`);
    const bucket = await mf.getR2Bucket(target.binding, target.worker);
    if (method === 'PUT') return (await bucket.put(key, body ?? '')), { status: 200 };
    if (method === 'DELETE') return (await bucket.delete(key)), { status: 200 };
    if (method === 'LIST') {
      const { prefix, cursor } = JSON.parse(body ?? '{}') as { prefix?: string; cursor?: string };
      const page = await bucket.list({ prefix, cursor, limit: 1000 });
      return { status: 200, body: JSON.stringify({ keys: page.objects.map((o) => o.key), cursor: page.truncated ? page.cursor : null }) };
    }
    const object = await bucket.get(key);
    return object ? { status: 200, body: await object.text() } : { status: 404 };
  });
  const stackKv = async (binding: string) => {
    const p = prepared.find((x) => ((x.local.config.kv_namespaces as Json[] | undefined) ?? []).some((k) => String(k.binding) === binding));
    if (!p) throw new Error(`no KV namespace bound as ${binding}`);
    return mf.getKVNamespace(binding, p.name);
  };
  setStackHooks({
    leftovers: (marker, ids, limit) => scanLeftovers(mf, prepared, marker, ids, limit),
    queue: async (app, binding, body) => {
      const p = prepared.find((x) => x.worker.app === app || x.name === app);
      if (!p) throw new Error(`no worker ${app} (${prepared.map((x) => x.worker.app).join(', ')})`);
      await (await mf.getQueueProducer(binding, p.name)).send(body);
    },
    kvDelete: async (binding, key) => (await stackKv(binding)).delete(key),
    kvGet: async (binding, key) => (await stackKv(binding)).get(key),
    kvPut: async (binding, key, value) => (await stackKv(binding)).put(key, value),
    secret: async (name, value) => {
      const p = prepared.find((x) => x.local.secrets.some((s) => s.secretName === name));
      if (!p) throw new Error(`no Secrets Store secret ${name}`);
      const binding = p.local.secrets.find((s) => s.secretName === name)!.binding;
      const api = (await mf.getSecretsStoreSecretAPI(binding, p.name))();
      const entry = (await api.list()).find((k) => k.name === name || k.name.endsWith(`/${name}`));
      if (entry) await api.update(value, (entry.metadata as { uuid: string }).uuid);
      else await api.create(value);
    },
    scheduled: async (app, cron, time) => {
      const p = prepared.find((x) => x.worker.app === app || x.name === app);
      if (!p) throw new Error(`no worker ${app} (${prepared.map((x) => x.worker.app).join(', ')})`);
      return (await mf.getWorker(p.name)).scheduled({ cron, scheduledTime: time });
    },
  });
  await timed('secrets', () => fillSecrets(mf, prepared));
  await timed('clients', () => localClients(mf, prepared));
  const statuses = await timed('health', () => health(prepared));
  timings.total = Date.now() - started;

  const apps = Object.fromEntries(prepared.map((p) => [p.worker.app, { url: url(p.worker.app), worker: p.name, health: statuses[p.worker.app] }]));
  writeFileSync(join(STATE_DIR, 'stack.json'), `${JSON.stringify({ host: HOST, apps, timings, ready: new Date().toISOString() }, null, 2)}\n`);
  log(`ready in ${(timings.total / 1000).toFixed(1)} s: ${prepared.map((p) => `${p.worker.app} ${url(p.worker.app)}`).join(', ')}`);
  if (flag('--check')) await stop();
}

if (import.meta.main) {
  // One broken connection (a browser closing a socket mid-transfer) must never stop the stack under a running suite
  process.on('uncaughtException', (error) => log(`uncaught (stack keeps running): ${(error as Error).stack ?? error}`));
  main().catch((error) => {
    log(`FAILED: ${(error as Error).stack ?? error}`);
    process.exit(1);
  });
}
