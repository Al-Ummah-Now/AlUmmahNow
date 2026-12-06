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

export async function auditSecrets(target: Cloudflare, wrangler: Wrangler, run: string, log: (line: string) => void,
  post: typeof fetch = fetch, delay = sleep) {
  const stores = await target.get<{id: string}[]>(target.account + '/secrets_store/stores');
  const {account, store, sitekey} = moveTargets((stores ?? []).map(item => item.id));
  if (account !== target.id) throw new Error('CF_MOVE_TARGET_ACCOUNT_ID is not the target account of the id maps');
  const widget = await target.get<{secret?: string}>(target.account + '/challenges/widgets/' + segment(sitekey)).catch(() => undefined);
  if (widget?.secret) actionsMask(widget.secret);
  const script = ('al-ummah-cf-move-audit-' + run.toLowerCase().replace(/[^a-z0-9-]/g, '-')).slice(0, 63);
  const bearer = randomBytes(32).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  actionsMask(bearer);
  const work = mkdtempSync(join(tmpdir(), 'cf-move-audit-'));
  const config = join(work, 'wrangler.json');
  try {
    writeFileSync(config, JSON.stringify(probeConfig(script, account, store)), {mode: 0o600});
    copyFileSync(workerModule, join(work, 'probe-worker.mjs'));
    wrangler('target', ['deploy', '--config', config]);
    const bulk = join(work, 'secrets.json');
    try {
      writeFileSync(bulk, JSON.stringify({PROBE_AUTH: bearer}), {mode: 0o600, flag: 'wx'});
      wrangler('target', ['secret', 'bulk', bulk, '--name', script, '--config', config]);
    } finally {
      rmSync(bulk, {force: true});
    }
    const {subdomain} = await ensureSubdomain(target);
    const body = JSON.stringify({account, mediaZone: zoneId('alummahnow.net'), saasZone: zoneId('alummahnow.org'), probeUrl: PROBE_URL, nonce});
    let reply: ProbeReply | undefined;
    for (let attempt = 0; !reply; attempt++) {
      const res = await post(`https://${script}.${subdomain}.workers.dev/probe`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90_000),
        headers: {authorization: 'Bearer ' + bearer, 'content-type': 'application/json'}, body,
      }).catch(() => undefined);
      if (res?.ok) {
        reply = await res.json() as ProbeReply;
        break;
      }
      await res?.body?.cancel();
      // A fresh workers.dev script takes a moment to reach every edge (and a new secret a moment to apply).
      if (attempt >= 60 || (res && ![401, 404].includes(res.status) && res.status < 500)) throw new Error('Probe call failed (HTTP ' + (res?.status ?? 'none') + ')');
      await delay(5_000);
    }
    const {markdown, failed} = auditReport(reply, nonce, widget?.secret);
    const verdict = failed ? `${failed} check(s) failed: those credentials must be re-minted in the target account, not copied.` : 'Every required check passed.';
    log(markdown);
    log('');
    log(verdict);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n\n' + verdict + '\n');
    return failed;
  } finally {
    try {
      wrangler('target', ['delete', script, '--force']);
    } catch {
      log('Could not delete the probe Worker ' + script + ': the workflow cleanup step tries again.');
    }
    rmSync(work, {recursive: true, force: true});
  }
}
