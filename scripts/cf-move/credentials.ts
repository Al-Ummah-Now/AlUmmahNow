import { createHmac, randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from '../release/jsonc.ts';
import { Cloudflare, segment, sleep } from './cloudflare.ts';
import { actionsMask } from './copy.ts';
import type { ZoneMap } from './dns.ts';
import type { IdMap } from './provision.ts';
import { ensureSubdomain, type Side } from './relay.ts';

// Side job audit-secrets (read-only): are the account-bound credentials in the shared Secrets Store valid in the
// target account? The secrets relay copied every value from the source store, and a credential scoped to the source
// account (an account-owned token, a token scoped to a source zone id, a Turnstile widget secret of a source widget)
// does not work in the target however faithfully it was copied (2026-12-05: media-cdn-api-token, every purge 401).
//
// A temporary probe Worker (probe-worker.mjs) bound to those entries runs the checks inside Cloudflare, so no value
// reaches the runner. It also reports whether an admin-set override exists (sealed in the admin, it wins over the
// store binding), which only the admin's own Test can judge. The job prints names, statuses and Cloudflare codes only.

const workerModule = fileURLToPath(new URL('./probe-worker.mjs', import.meta.url));
const idMapDir = fileURLToPath(new URL('./id-maps/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

/** Cloudflare's documented always-pass Turnstile test secret (public). */
export const TURNSTILE_TEST_SECRET = '1x0000000000000000000000000000000AA';
export const PROBE_URL = 'https://media.alummahnow.net/pub/_access-check/none';
export type Env = 'production' | 'stage' | 'qa';
const ENVS: Env[] = ['production', 'stage', 'qa'];
const MAP_NAME: Record<Env, string> = {production: 'prod', stage: 'stage', qa: 'qa'};

export type ProbeCheck = {secret: string; check: string; ok: boolean; status: number; codes: number[]; refused?: boolean; optional?: boolean};
type Presence = {present: boolean | null; uploaded?: string | null; error?: string};
export type ProbeReply = {checks: ProbeCheck[]; digests: Record<string, string | null>; overrides: Record<Env, Record<string, Presence>>};

function readMap(env: Env, dir = idMapDir): IdMap {
  return JSON.parse(readFileSync(join(dir, MAP_NAME[env] + '.json'), 'utf8')) as IdMap;
}

/**
 * The target store, account and the one Turnstile widget, from the move's id maps: the store is the one target id all
 * three maps share that the target account lists as a Secrets Store.
 */
export function moveTargets(storeIds: string[], dir = idMapDir) {
  const maps = ENVS.map(env => readMap(env, dir));
  const accounts = new Set(maps.map(map => map.targetAccount));
  if (accounts.size !== 1) throw new Error('The id maps name different target accounts');
  const shared = (pick: (map: IdMap) => string[]) => pick(maps[0]!).filter(id => maps.every(map => pick(map).includes(id)));
  const stores = shared(map => Object.values(map.ids)).filter(id => storeIds.includes(id));
  if (stores.length !== 1) throw new Error(`Expected one Secrets Store shared by the id maps in the target account, found ${stores.length}`);
  const widgets = shared(map => Object.values(map.widgets ?? {}));
  if (widgets.length !== 1) throw new Error(`Expected one Turnstile widget shared by the id maps, found ${widgets.length}`);
  return {account: [...accounts][0]!, store: stores[0]!, sitekey: widgets[0]!};
}

export function zoneId(name: string, dir = idMapDir) {
  const map = JSON.parse(readFileSync(join(dir, 'zone-map.json'), 'utf8')) as ZoneMap;
  const entry = Object.values(map).find(zone => zone.name === name);
  if (!entry) throw new Error('zone-map.json has no ' + name);
  return entry.id;
}

type Binding = {binding: string; database_id?: string; bucket_name?: string};
type AdminApiConfig = {d1_databases?: Binding[]; r2_buckets?: Binding[]; env?: Record<string, AdminApiConfig>};

/** admin-api's REPORTS_DB, COSTS_DB and global_settings per env, where the admin keeps credential overrides. */
export function adminStores(root = repoRoot) {
  const read = (file: string) => parseJsonc(readFileSync(join(root, 'apps/admin-api', file), 'utf8')) as AdminApiConfig;
  const main = read('wrangler.jsonc');
  const configs: Record<Env, AdminApiConfig> = {production: main, stage: main.env?.stage ?? {}, qa: read('wrangler.qa.jsonc')};
  const d1: {binding: string; database_id: string}[] = [];
  const r2: {binding: string; bucket_name: string}[] = [];
  for (const env of ENVS) {
    const config = configs[env];
    const key = env.toUpperCase();
    for (const name of ['REPORTS_DB', 'COSTS_DB']) {
      const id = config.d1_databases?.find(item => item.binding === name)?.database_id;
      if (!id) throw new Error(`admin-api ${env} has no ${name}`);
      d1.push({binding: name.replace('_DB', '') + '_' + key, database_id: id});
    }
    const bucket = config.r2_buckets?.find(item => item.binding === 'global_settings')?.bucket_name;
    if (!bucket) throw new Error(`admin-api ${env} has no global_settings bucket`);
    r2.push({binding: 'GS_' + key, bucket_name: bucket});
  }
  return {d1, r2};
}

export function probeConfig(script: string, account: string, store: string, admin = adminStores()) {
  const secret = (binding: string, name: string) => ({binding, store_id: store, secret_name: name});
  return {
    name: script, main: 'probe-worker.mjs', compatibility_date: '2025-04-12', account_id: account,
    workers_dev: true, preview_urls: false, logpush: false, observability: {enabled: false},
    secrets_store_secrets: [
      secret('MEDIA', 'media-cdn-api-token'), secret('SAAS', 'sites-saas-token'), secret('MANAGER', 'cloudflare-token-manager'),
      secret('TS', 'turnstile-secret'), secret('TS_TEST', 'turnstile-secret-test'),
    ],
    d1_databases: admin.d1.map(item => ({...item, database_name: item.binding.toLowerCase()})),
    r2_buckets: admin.r2,
  };
}

const hmac = (nonce: string, value: string) => createHmac('sha256', nonce).update(value).digest('hex');

/** One row per check, plus the Turnstile comparisons and the overrides, as Markdown. Names and codes only. */
export function auditReport(reply: ProbeReply, nonce: string, widgetSecret: string | undefined) {
  const lines = ['# Account-bound credentials in the shared Secrets Store', '',
    '| Secrets Store secret | check | result | HTTP | Cloudflare codes |', '| --- | --- | --- | --- | --- |'];
  for (const c of reply.checks) {
    const result = c.ok ? 'ok' : c.optional ? 'missing (optional)' : c.refused ? 'REFUSED (not authorized)' : 'FAILED';
    lines.push(`| ${c.secret} | ${c.check} | ${result} | ${c.status || '-'} | ${c.codes.join(',') || '-'} |`);
  }
  const compare = (name: string, expected: string | undefined, label: string) => {
    const got = reply.digests[name];
    const result = !got ? 'MISSING' : !expected ? 'not compared (expected value unavailable)' : got === hmac(nonce, expected) ? 'ok' : 'MISMATCH';
    lines.push(`| ${name} | equals ${label} | ${result} | - | - |`);
  };
  compare('turnstile-secret', widgetSecret, "the target widget's secret");
  compare('turnstile-secret-test', TURNSTILE_TEST_SECRET, "Cloudflare's always-pass test secret");
  lines.push('', '## Admin-set overrides (win over the store binding; judge them with the admin\'s own Test)', '',
    '| env | where | present |', '| --- | --- | --- |');
  for (const env of ENVS) {
    for (const [where, p] of Object.entries(reply.overrides[env] ?? {})) {
      lines.push(`| ${env} | ${where} | ${p.present === null ? 'unknown (' + (p.error ?? 'unreadable') + ')' : p.present ? 'yes' + (p.uploaded ? ', ' + p.uploaded.slice(0, 10) : '') : 'no'} |`);
    }
  }
  const failed = reply.checks.filter(c => !c.ok && !c.optional).length +
    ['turnstile-secret', 'turnstile-secret-test'].filter(name => lines.some(line => line.startsWith(`| ${name} | equals`) && /MISMATCH|MISSING/.test(line))).length;
  return {markdown: lines.join('\n'), failed};
}

export type Wrangler = (side: Side, args: string[]) => void;
type Probe = {call<T>(path: string, body: unknown): Promise<T>; close(): Promise<void>};

/** Resolves the move's target account, store and Turnstile widget, and the widget's current secret (masked). */
async function targets(target: Cloudflare) {
  const stores = await target.get<{id: string}[]>(target.account + '/secrets_store/stores');
  const resolved = moveTargets((stores ?? []).map(item => item.id));
  if (resolved.account !== target.id) throw new Error('CF_MOVE_TARGET_ACCOUNT_ID is not the target account of the id maps');
  const widget = await target.get<{secret?: string}>(target.account + '/challenges/widgets/' + segment(resolved.sitekey)).catch(() => undefined);
  if (widget?.secret) actionsMask(widget.secret);
  return {...resolved, widgetSecret: widget?.secret};
}

/**
 * Deploys probe-worker.mjs into the target as `script`, with `config` (bindings) and `secrets` (Worker secrets set
 * from a removed temp file, never arguments), and calls it over workers.dev with a one-run bearer. close() deletes it.
 */
async function deployProbe(target: Cloudflare, wrangler: Wrangler, script: string, config: object, secrets: Record<string, string>,
  log: (line: string) => void, post: typeof fetch, delay: typeof sleep): Promise<Probe> {
  const bearer = randomBytes(32).toString('hex');
  actionsMask(bearer);
  const work = mkdtempSync(join(tmpdir(), 'cf-move-probe-'));
  const file = join(work, 'wrangler.json');
  const close = async () => {
    try {
      wrangler('target', ['delete', script, '--force']);
    } catch {
      log('Could not delete the probe Worker ' + script + ': the workflow cleanup step tries again.');
    }
    rmSync(work, {recursive: true, force: true});
  };
  try {
    writeFileSync(file, JSON.stringify(config), {mode: 0o600});
    copyFileSync(workerModule, join(work, 'probe-worker.mjs'));
    wrangler('target', ['deploy', '--config', file]);
    const bulk = join(work, 'secrets.json');
    try {
      writeFileSync(bulk, JSON.stringify({...secrets, PROBE_AUTH: bearer}), {mode: 0o600, flag: 'wx'});
      wrangler('target', ['secret', 'bulk', bulk, '--name', script, '--config', file]);
    } finally {
      rmSync(bulk, {force: true});
    }
    const {subdomain} = await ensureSubdomain(target);
    const call = async <T>(path: string, body: unknown): Promise<T> => {
      for (let attempt = 0; ; attempt++) {
        const res = await post(`https://${script}.${subdomain}.workers.dev${path}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
          headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'}, body: JSON.stringify(body),
        }).catch(() => undefined);
        if (res?.ok) return await res.json() as T;
        await res?.body?.cancel();
        // A fresh workers.dev script takes a moment to reach every edge (and a new secret a moment to apply).
        if (attempt >= 60 || (res && ![401, 404].includes(res.status) && res.status < 500)) throw new Error('Probe call failed (HTTP ' + (res?.status ?? 'none') + ')');
        await delay(5_000);
      }
    };
    return {call, close};
  } catch (error) {
    await close();
    throw error;
  }
}

const probeName = (kind: string, run: string) => ('al-ummah-cf-move-' + kind + '-' + run.toLowerCase().replace(/[^a-z0-9-]/g, '-')).slice(0, 63);

export async function auditSecrets(target: Cloudflare, wrangler: Wrangler, run: string, log: (line: string) => void,
  post: typeof fetch = fetch, delay = sleep) {
  const {account, store, widgetSecret} = await targets(target);
  const script = probeName('audit', run);
  const nonce = randomBytes(32).toString('hex');
  const probe = await deployProbe(target, wrangler, script, probeConfig(script, account, store), {}, log, post, delay);
  try {
    const reply = await probe.call<ProbeReply>('/probe', {account, mediaZone: zoneId('alummahnow.net'), saasZone: zoneId('alummahnow.org'), probeUrl: PROBE_URL, nonce});
    const {markdown, failed} = auditReport(reply, nonce, widgetSecret);
    const verdict = failed ? `${failed} check(s) failed: those credentials must be re-minted in the target account, not copied.` : 'Every required check passed.';
    log(markdown);
    log('');
    log(verdict);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n\n' + verdict + '\n');
    return failed;
  } finally {
    await probe.close();
  }
}

export const TURNSTILE_STORE_NAME = 'turnstile-secret';
/** The production widget the Workers' TURNSTILE_SITE_KEY names (apps/admin-api, apps/api-videos, Auth). */
export const TURNSTILE_SITEKEY = '0x4AAAAAAGYo3M-KEXkp9iCk';

/** Siteverify with a token that can never be valid: a working secret is told the response is bad, a broken one the secret is. */
export function turnstileVerdict(codes: string[]) {
  if (codes.some(code => code === 'invalid-input-secret' || code === 'missing-input-secret')) return 'the secret is refused';
  if (!codes.includes('invalid-input-response')) return 'unexpected answer (' + (codes.join(',') || 'no error codes') + ')';
  return undefined;
}

/**
 * Side job store-turnstile: copies the target widget's secret into Secrets Store turnstile-secret (production's
 * TURNSTILE_SECRET). The widget comes from the id maps and must be the sitekey the Workers use. The value is checked
 * with siteverify from inside Cloudflare (a probe Worker holding it as a Worker secret) and written only when
 * Cloudflare accepts it as a secret. Without `apply` it stops after the check. The value is never printed.
 */
export async function storeTurnstile(target: Cloudflare, wrangler: Wrangler, run: string, apply: boolean, log: (line: string) => void,
  post: typeof fetch = fetch, delay = sleep) {
  const {account, store, sitekey, widgetSecret} = await targets(target);
  if (sitekey !== TURNSTILE_SITEKEY) throw new Error('The id maps name another widget than the one the Workers use');
  if (!widgetSecret) throw new Error('The target widget has no readable secret');
  const script = probeName('turnstile', run);
  const probe = await deployProbe(target, wrangler, script,
    {name: script, main: 'probe-worker.mjs', compatibility_date: '2025-04-12', account_id: account, workers_dev: true, preview_urls: false,
      logpush: false, observability: {enabled: false}}, {CANDIDATE: widgetSecret}, log, post, delay);
  let codes: string[];
  try {
    codes = (await probe.call<{codes?: string[]}>('/turnstile', {})).codes ?? [];
  } finally {
    await probe.close();
  }
  const problem = turnstileVerdict(codes);
  if (problem) throw new Error('Siteverify check failed: ' + problem + '. Nothing was written.');
  log('siteverify  ok   Cloudflare accepts the target widget\'s secret (a bad test token answers invalid-input-response)');
  const base = target.account + '/secrets_store/stores/' + segment(store) + '/secrets';
  const found = (await target.list<{id: string; name: string}>(base, {search: TURNSTILE_STORE_NAME, per_page: 100}))
    .filter(item => item.name === TURNSTILE_STORE_NAME);
  if (found.length !== 1) throw new Error(`Expected one Secrets Store secret named ${TURNSTILE_STORE_NAME}, found ${found.length}. Nothing was written.`);
  if (!apply) {
    log(`dry run     ${TURNSTILE_STORE_NAME} would be replaced with the widget's secret (confirm with "APPLY store turnstile-secret")`);
    return false;
  }
  await target.write('PATCH', base + '/' + segment(found[0]!.id), {value: widgetSecret, scopes: ['workers'], comment: 'Turnstile widget secret (target account), set by cf-move store-turnstile'});
  log(`secret      updated Secrets Store ${TURNSTILE_STORE_NAME}`);
  return true;
}
