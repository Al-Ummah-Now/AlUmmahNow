/**
 * Tenants stay apart (wiki AUN-TENANTS 3.2 and 3.3). Fails when:
 *
 * - a binding, var or secret in any wrangler file or the secrets manifest is in neither list of
 *   packages/tenancy/src/worker/bindings.ts, is in both, or has another kind there;
 * - a Worker's entry file (wrangler `main`) doesn't export its handlers through `withTenancy`;
 * - a Durable Object that takes an `env` doesn't get its tenant's through `tenantObjectEnv`;
 * - any other file reaches for the plain `env`: `env` from `cloudflare:workers`, or the functions
 *   that make a tenant's env;
 * - a file not listed here asks for the platform's store (`platformStore`);
 * - a module remembers something for every tenant at once, keeps HTTP cache entries under a key without
 *   the tenant, or reads a tenant's setting from process.env while it loads (tenant-state.ts).
 *
 * Usage: node --experimental-strip-types scripts/ci/check-tenancy.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindingKinds, isPlatformBinding, PLATFORM_BINDINGS, TENANT_BINDINGS, type BindingKind } from '../../packages/tenancy/src/worker/bindings.ts';
import { SECRETS_MANIFEST } from '../release/secrets-manifest.ts';
import { parseJsonc } from '../release/jsonc.ts';
import { cacheKeysApart, loadTimeEnv, moduleState } from './tenant-state.ts';

/** Files besides the entry files that make a tenant's env, with the reason. */
export const ENV_MAKERS: Record<string, string> = {
  'apps/websocket-server/src/websocket.ts': 'Durable Object',
  'apps/api-videos/src/endpoints/video/tus/tusProxy.ts': 'Durable Object',
  'apps/media/src/transcoder.ts': "Durable Object; its container's requests arrive with the plain env",
  'apps/media/src/slots.ts': 'a Durable Object: its name says the tenant',
};

/** Files that may read a platform-wide value out of a tenant's store (PLATFORM_PARTS), with which one. */
export const PLATFORM_READERS: Record<string, string> = {
  'apps/admin-api/src/lib/csam.ts': 'csam_settings',
  'apps/admin-api/src/lib/moderation/retention.ts': 'csam_settings',
  'apps/admin-api/src/routers/mediaTroubleshoot.router.ts': 'the Cloudflare troubleshooting token',
  'apps/admin-api/src/lib/tenant-retention.ts': 'how long error records are kept',
};

/** Files that may open another tenant's env (otherTenantEnv), with why. Each checks the platform admin role. */
export const CROSS_TENANT_READERS: Record<string, string> = {
  'apps/admin-api/src/routers/tenants.router.ts': "the Brands list: each brand's saved name and pictures, for a platform admin",
};

/** Set at upload, not in a wrangler file (scripts/release/skew-mapping.ts). */
const SET_AT_UPLOAD = ['CF_DEPLOYMENT_MAPPING'];

/** Wrangler keys that bind something, and the kind each is. Any other key holding bindings fails the check. */
const KINDS: Record<string, BindingKind | 'platform'> = {
  d1_databases: 'd1',
  r2_buckets: 'r2',
  analytics_engine_datasets: 'analytics',
  kv_namespaces: 'kv',
  durable_objects: 'object',
  ratelimits: 'limiter',
  queues: 'queue',
  services: 'service',
  vars: 'value',
  secrets_store_secrets: 'value',
  ai: 'platform',
  images: 'platform',
  assets: 'platform',
  version_metadata: 'platform',
};

type Json = Record<string, unknown>;

export interface Binding {
  name: string;
  kind: BindingKind | 'platform' | 'unknown';
  where: string;
}

/** Every binding of one wrangler config, its named environments included. */
export function bindingsOf(config: Json, where: string): Binding[] {
  const found: Binding[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key === 'env') {
      for (const [name, env] of Object.entries(value as Record<string, Json>)) found.push(...bindingsOf(env, `${where} [${name}]`));
      continue;
    }
    const kind = KINDS[key] ?? 'unknown';
    if (key === 'vars') {
      for (const name of Object.keys(value as Json)) found.push({ name, kind, where });
      continue;
    }
    const entries = key === 'queues' ? (value as Json).producers : key === 'durable_objects' ? (value as Json).bindings : value;
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      if (!entry || typeof entry !== 'object') continue;
      const { binding, name } = entry as { binding?: string; name?: string };
      const bound = binding ?? (key === 'durable_objects' || key === 'ratelimits' ? name : undefined);
      if (bound) found.push({ name: bound, kind, where });
    }
  }
  return found;
}

export function bindingProblem({ name, kind, where }: Binding): string | null {
  if (kind === 'unknown') return `${where}: ${name} is a kind of binding scripts/ci/check-tenancy.ts doesn't know; add it to KINDS and to packages/tenancy/src/worker/env.ts`;
  const platform = isPlatformBinding(name);
  const kinds = bindingKinds(name);
  if (platform && kinds.length) return `${where}: ${name} is listed both as a tenant's own and as platform-wide`;
  if (platform) return null;
  if (!kinds.length) return `${where}: ${name} is not classified. Add it to TENANT_BINDINGS, or to PLATFORM_BINDINGS with the reason (packages/tenancy/src/worker/bindings.ts)`;
  return kinds.includes(kind as BindingKind) ? null : `${where}: ${name} is a ${kind} binding, but classified as ${kinds.join(' and ')}`;
}

const MAKERS = /\b(withTenancy|tenantEnv|tenantObjectEnv|installTenantProcessEnv)\s*\(/;
const GLOBAL_ENV = /import\s*(?:type\s*)?\{[^}]*\benv\b[^}]*\}\s*from\s*['"]cloudflare:workers['"]/;

/** What is wrong with one source file that is not an entry file. */
export function sourceProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  if (GLOBAL_ENV.test(text)) problems.push(`${file}: imports the plain env from cloudflare:workers; take the env the handler was given`);
  const made = MAKERS.exec(text);
  if (made && !(file in ENV_MAKERS)) problems.push(`${file}: ${made[1]} belongs to entry files; take the env the handler was given`);
  if (/\botherTenantEnv\s*\(/.test(text) && !(file in CROSS_TENANT_READERS)) problems.push(`${file}: otherTenantEnv opens another tenant's data; add the file to CROSS_TENANT_READERS with why`);
  if (/\bplatformStore\s*\(/.test(text) && !(file in PLATFORM_READERS)) problems.push(`${file}: platformStore reads another tenant's store; add the file to PLATFORM_READERS with what it reads`);
  return problems;
}

/** Packages and apps whose code a Worker runs. The others run on a developer's computer or in CI. */
const WORKER_CODE = /^(?:apps\/(?!log-service\/)|packages\/(?:api-client|logger|shared-types|theme-packages)\/)/;

/** What one file would mix up between the tenants an isolate serves. */
export function isolateProblems(file: string, text: string): string[] {
  if (!WORKER_CODE.test(file)) return [];
  const problems = moduleState(file, text)
    .filter((state) => !state.safe)
    .map(({ name, line }) => `${file}:${line}: ${name} is shared by every tenant; make it with perTenant or tenantMap, or say why that is right (// tenant-safe: …)`);
  if (!cacheKeysApart(text)) problems.push(`${file}: HTTP cache keys need tenantCacheKey, or the reason they don't (// tenant-safe cache: …)`);
  for (const name of loadTimeEnv(file, text)) {
    if (bindingKinds(name).length) problems.push(`${file}: process.env.${name} is read while the module loads, so every tenant gets Al Ummah Now's; read it in a function`);
  }
  return problems;
}

export function entryProblem(file: string, text: string): string | null {
  return /^export default withTenancy\(/m.test(text) ? null : `${file}: the Worker's handlers must be exported through withTenancy (@al-ummah/tenancy/worker)`;
}

/** A Durable Object class that takes an env and doesn't turn it into its tenant's. */
export function objectProblem(file: string, className: string, text: string): string | null {
  const start = text.search(new RegExp(`\\bclass ${className}\\b`));
  if (start < 0) return `${file}: Durable Object ${className} not found`;
  const rest = text.slice(start);
  const next = rest.slice(1).search(/^export (?:abstract )?class /m);
  const body = next < 0 ? rest : rest.slice(0, next + 1);
  const usesEnv = /\bthis\.env\b|constructor\([^)]*\benv\b/.test(body);
  if (!usesEnv) return null;
  if (!body.includes('tenantObjectEnv(')) return `${file}: ${className} uses its env without tenantObjectEnv(ctx, env)`;
  return text.includes(`objectRunsForTenant(${className});`) ? null : `${file}: ${className} needs objectRunsForTenant(${className}) after it, or its caches and log lines don't know the tenant`;
}

const SKIP_DIR = new Set(['node_modules', 'dist', '.wrangler', '.open-next', '.next', '__tests__', 'test', 'tests', 'e2e', '__mocks__']);

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIP_DIR.has(name)) yield* sources(path);
    } else if (/\.tsx?$/.test(name) && !/\.(test|spec|d)\.tsx?$/.test(name)) yield path;
  }
}

/** Every problem in the repo. */
export function checkRepo(root: string): string[] {
  const problems = new Set<string>();
  const entries = new Set<string>();
  const objects = new Map<string, string>();
  const bound = new Set<string>(SET_AT_UPLOAD);
  /** Names the code mentions: a var may be set outside the wrangler files */
  const read = new Set<string>();
  const note = (binding: Binding) => {
    bound.add(binding.name);
    const problem = bindingProblem(binding);
    if (problem) problems.add(problem);
  };

  for (const app of readdirSync(join(root, 'apps'))) {
    const dir = join(root, 'apps', app);
    for (const file of readdirSync(dir).filter((f) => /^wrangler.*\.jsonc?$/.test(f))) {
      const config = parseJsonc(readFileSync(join(dir, file), 'utf8')) as Json;
      const where = `apps/${app}/${file}`;
      bindingsOf(config, where).forEach(note);
      if (typeof config.main !== 'string') continue;
      const main = `apps/${app}/${config.main}`;
      entries.add(main);
      for (const { class_name, script_name } of ((config.durable_objects as Json | undefined)?.bindings ?? []) as { class_name: string; script_name?: string }[]) {
        if (!script_name) objects.set(class_name, main);
      }
    }
  }
  for (const worker of SECRETS_MANIFEST) {
    for (const secret of [...(worker.required ?? []), ...(worker.clientIdVars ?? [])]) note({ name: secret.name, kind: 'value', where: `secrets manifest (${worker.app})` });
  }
  for (const main of entries) {
    const problem = entryProblem(main, readFileSync(join(root, main), 'utf8'));
    if (problem) problems.add(problem);
  }
  for (const [className, main] of objects) {
    // The entry file exports the class from the file that holds it
    const from = new RegExp(`(?:import|export) \\{[^}]*\\b${className}\\b[^}]*\\} from ['"](\\.[^'"]+)['"]`).exec(readFileSync(join(root, main), 'utf8'))?.[1];
    const file = from ? relative(root, resolve(root, dirname(main), `${from.replace(/\.[jt]s$/, '')}.ts`)) : main;
    const problem = existsSync(join(root, file)) ? objectProblem(file, className, readFileSync(join(root, file), 'utf8')) : `${file}: Durable Object ${className} not found`;
    if (problem) problems.add(problem);
  }
  for (const area of ['apps', 'packages']) {
    for (const name of readdirSync(join(root, area))) {
      const dir = join(root, area, name, 'src');
      if (name === 'tenancy' || !existsSync(dir)) continue;
      for (const path of sources(dir)) {
        const file = relative(root, path);
        const text = readFileSync(path, 'utf8');
        for (const [word] of text.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) read.add(word);
        if (!entries.has(file)) sourceProblems(file, text).forEach((p) => problems.add(p));
        isolateProblems(file, text).forEach((p) => problems.add(p));
      }
    }
  }
  for (const name of [...Object.keys(PLATFORM_BINDINGS), ...Object.values(TENANT_BINDINGS).flat()]) {
    if (!bound.has(name) && !read.has(name)) problems.add(`packages/tenancy/src/worker/bindings.ts: ${name} is neither bound nor read anywhere; remove it`);
  }
  return [...problems];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkRepo(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
  if (problems.length) {
    console.error(`Tenancy check failed:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Tenancy: every binding is classified, only entry files touch the plain env, and nothing is kept for all tenants at once.');
}
