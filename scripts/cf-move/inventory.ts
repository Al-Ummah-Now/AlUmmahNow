import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonc } from '../release/jsonc.ts';

export const repositories = ['AlUmmahNow', 'AlUmmahNowAuth', 'AlUmmahNowCMS', 'AlUmmahNowUI'];
export const environments = ['qa', 'stage', 'prod'] as const;
export type Environment = typeof environments[number];
export const zones = ['net', 'org', 'com', 'dev', 'link', 'app'].map(tld => 'alummahnow.' + tld);

type Binding = {
  id?: string; binding?: string; name?: string; database_id?: string; database_name?: string;
  bucket_name?: string; jurisdiction?: string; queue?: string; dead_letter_queue?: string;
  store_id?: string; secret_name?: string; dataset?: string; class_name?: string; script_name?: string;
};
export type Config = {
  name?: string;
  account_id?: string;
  env?: Record<string, Config>;
  d1_databases?: Binding[];
  kv_namespaces?: Binding[];
  r2_buckets?: Binding[];
  secrets_store_secrets?: Binding[];
  analytics_engine_datasets?: Binding[];
  durable_objects?: { bindings: Binding[] };
  queues?: { producers?: Binding[]; consumers?: Binding[] };
  route?: string | Route;
  routes?: (string | Route)[];
  triggers?: { crons: string[] };
  containers?: unknown[];
  ai?: unknown;
  images?: unknown;
  ratelimits?: unknown[];
};
type Route = { pattern: string; zone_id?: string; zone_name?: string; custom_domain?: boolean };
export type Kind = 'worker' | 'd1' | 'r2' | 'kv' | 'queue' | 'store' | 'dataset';
export type Resource = {
  kind: Kind; name: string; id?: string; policy?: string; jurisdiction?: string; bindings: string[]; refs: string[];
};

export function configFiles(root: string, repo: string) {
  const directory = join(root, repo);
  return execFileSync('git', ['ls-files', '-z', '*wrangler*.json', '*wrangler*.jsonc'], {
    cwd: directory, encoding: 'utf8',
  }).split('\0').filter(Boolean).map(file => ({
    file, repo, config: parseJsonc(readFileSync(join(directory, file), 'utf8')) as Config,
  }));
}

export function selections(file: string, config: Config) {
  const entries: { env: Environment; key?: string; config: Config; name: string }[] = [];
  const basename = file.split('/').at(-1)!;
  if (!/^wrangler(?:\.(production|qa))?\.jsonc?$/.test(basename)) return entries;
  if (/^wrangler\.qa\./.test(basename)) {
    if (config.name) entries.push({ env: 'qa', config, name: config.name });
    return entries;
  }
  const prodKey = config.env?.production ? 'production' : undefined;
  const prod = prodKey ? config.env![prodKey] : config;
  if (prod.name && (file === 'apps/dev/wrangler.jsonc' || !/-(dev|local|preview|staging)$/.test(prod.name))) {
    entries.push({ env: 'prod', key: prodKey, config: prod, name: prod.name });
  }
  for (const env of ['qa', 'stage'] as const) {
    const child = config.env?.[env];
    if (child && config.name) entries.push({ env, key: env, config: child, name: child.name ?? `${config.name}-${env}` });
  }
  return entries;
}

const kvPolicies: Record<string, string> = {
  AUTH_STORAGE: 'copy', TOKEN_REVOCATIONS: 'copy', APP_CONFIG: 'copy', AUTH_THEMES: 'copy',
  FEED: 'rebuild', CONTENT_SNAPSHOT: 'rebuild',
  TUS_SESSIONS: 'empty', HUMAN_VERIFIED: 'empty', SCHEDULER_LOCKS: 'empty', SCHEDULER_METRICS: 'empty',
};

export function inventory(root: string, env: Environment) {
  const resources = new Map<string, Resource>();
  const workers = [];
  const excluded = [];
  for (const repo of repositories) {
    for (const {file, config} of configFiles(root, repo)) {
      const ref = `${repo}/${file}`;
      const selected = selections(file, config);
      if (selected.length === 0) excluded.push(ref);
      for (const key of Object.keys(config.env ?? {})) {
        if (!selected.some(entry => entry.key === key)) excluded.push(`${ref}#${key}`);
      }
      const entry = selected.find(entry => entry.env === env);
      if (!entry) continue;
      const c = entry.config;
      const location = entry.key ? `${ref}#${entry.key}` : ref;
      function add(kind: Kind, name: string | undefined, binding: Binding = {}, policy?: string) {
        if (!name) throw new Error(`Missing ${kind} name at ${location}`);
        const id = binding.database_id ?? binding.store_id ?? binding.id;
        const key = `${kind}:${kind === 'kv' || kind === 'store' ? id : name}`;
        const existing = resources.get(key);
        if (existing && (existing.id !== id || existing.jurisdiction !== binding.jurisdiction)) {
          throw new Error(`Conflicting ${kind} identity for ${name} at ${location}`);
        }
        const item: Resource = existing ?? {
          kind, name, id, policy, jurisdiction: binding.jurisdiction, bindings: [], refs: [],
        };
        if (policy === 'dlq') item.policy = 'dlq';
        if (binding.binding && !item.bindings.includes(binding.binding)) item.bindings.push(binding.binding);
        if (!item.refs.includes(location)) item.refs.push(location);
        resources.set(key, item);
      }
      add('worker', entry.name);
      // Every D1 database is copied. The search DB is not only an index: it holds admin jobs, billing, creator
      // tiers, channel access and the caption ledger next to the FTS tables (copied row by row, see copy.ts).
      for (const b of c.d1_databases ?? []) add('d1', b.database_name, b, 'copy');
      for (const b of c.r2_buckets ?? []) add('r2', b.bucket_name, b, b.bucket_name?.startsWith('al-ummah-now-csam-evidence') ? 'preserve' : 'copy');
      for (const b of c.kv_namespaces ?? []) add('kv', b.binding, b, kvPolicies[b.binding ?? ''] ?? 'review');
      for (const b of c.secrets_store_secrets ?? []) add('store', b.store_id, b);
      for (const b of c.analytics_engine_datasets ?? []) add('dataset', b.dataset, b, 'new-history');
      for (const b of [...c.queues?.producers ?? [], ...c.queues?.consumers ?? []]) {
        add('queue', b.queue, {}, b.queue?.includes('-dlq') ? 'dlq' : undefined);
        if (b.dead_letter_queue) add('queue', b.dead_letter_queue, {}, 'dlq');
      }
      workers.push({
        name: entry.name, ref: location, account: c.account_id ?? config.account_id,
        routes: c.routes ?? (c.route ? [c.route] : []), crons: c.triggers?.crons ?? [],
        durableObjects: c.durable_objects?.bindings ?? [], containers: c.containers?.length ?? 0,
        workersAI: Boolean(c.ai), images: Boolean(c.images), rateLimiters: c.ratelimits?.length ?? 0,
        storeSecrets: (c.secrets_store_secrets ?? []).map(b => b.secret_name),
      });
    }
  }
  return {
    env, zones, excluded,
    workers: workers.sort((a, b) => a.name.localeCompare(b.name)),
    resources: [...resources.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
  };
}

export type Inventory = ReturnType<typeof inventory>;
