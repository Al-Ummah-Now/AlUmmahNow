import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, Cloudflare, segment } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { ZoneMap } from './dns.ts';
import { envOfHost } from './interim.ts';
import type { Inventory } from './inventory.ts';
import type { Side } from './relay.ts';

// Going live in the target one environment at a time, outside the account-wide cutover (`go-live --phase a,b`). The registrar move happened
// before the cutover, so production is brought up first: its Workers are created as stubs, its hostnames are attached
// to them, the plain secrets are generated, and the deploy workflow (cf-move-deploy.yml) then replaces each stub with
// the real Worker.

export const goLivePhases = ['bootstrap-workers', 'attach-domains', 'rotate-plain-secrets', 'enable-target-writes',
  'recreate-hostnames', 'resume-target', 'bridge-source-queues', 'restore-workflows'] as const;
export type GoLivePhase = typeof goLivePhases[number];
/** Phases that act on the copied data or open the target to writes: they need the verified final copy. */
export const afterFinalCopy: readonly GoLivePhase[] = ['rotate-plain-secrets', 'enable-target-writes', 'resume-target', 'bridge-source-queues'];

/**
 * Fresh mode brings QA or stage up empty in the target, its data being disposable test data: no freeze, no copy and
 * no bridge, so nothing reads the old account. Only steps that act on the target alone run; the phases that would
 * otherwise wait for the verified final copy run without it, and the bridge, which lives in the old account, never.
 */
export const freshSteps = ['provision', 'go-live'] as const;
export function assertFresh(env: string, step: string, phases: string[]) {
  if (env !== 'qa' && env !== 'stage') throw new Error('Fresh mode is for QA and stage only: production keeps its data');
  if (!(freshSteps as readonly string[]).includes(step)) throw new Error(step + ' reads or changes the old account: fresh mode runs only ' + freshSteps.join(' and '));
  if (step === 'go-live' && phases.includes('bridge-source-queues')) throw new Error('A fresh environment has no source queues to bridge');
}

// A page for a browser, JSON for everything else (the native apps and API clients then show their offline state
// instead of a parse error). No binding and no route: it only answers on the hostnames attached to it.
export const stub = `const en = 'Al Ummah Now is being moved to new servers. It will be back shortly.';
const ar = 'يجري نقل الأمة الآن إلى خوادم جديدة. ستعود الخدمة بعد قليل.';
const page = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta name="robots" content="noindex"><title>Al Ummah Now</title><style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;' +
  'display:grid;place-items:center;background:#0f172a;color:#f8fafc;text-align:center}main{padding:24px;max-width:36rem}p{font-size:1.15rem;' +
  'line-height:1.7}</style></head><body><main><h1>Al Ummah Now</h1><p>' + en + '</p><p lang="ar" dir="rtl">' + ar + '</p></main></body></html>';
export default {
  fetch(request) {
    const headers = {'retry-after': '120', 'cache-control': 'no-store'};
    if ((request.headers.get('accept') ?? '').includes('text/html')) {
      return new Response(page, {status: 503, headers: {...headers, 'content-type': 'text/html; charset=utf-8'}});
    }
    return Response.json({error: 'service_unavailable', code: 'maintenance', message: en, message_ar: ar, retry_after: 120},
      {status: 503, headers: {...headers, 'access-control-allow-origin': '*'}});
  },
};
`;
const scriptPath = (target: Cloudflare, name: string) => target.account + '/workers/scripts/' + segment(name);

/**
 * Creates every Worker of the environment that the target does not have yet as a stub with no route and no binding.
 * Workers bind each other in cycles (the videos API, media and the processor), and a binding to a Worker that does
 * not exist fails the deploy; the plain-secret rotation also needs the scripts to exist. A stub answers 503 and is
 * replaced by the first real deploy. Existing Workers are never touched.
 */
export async function bootstrapWorkers(target: Cloudflare, inventory: Inventory, wrangler: (side: Side, args: string[]) => void,
  log: (line: string) => void) {
  const missing: string[] = [];
  for (const worker of inventory.workers) {
    if (!(await target.optional(scriptPath(target, worker.name) + '/settings'))) missing.push(worker.name);
  }
  for (const name of missing) {
    const work = mkdtempSync(join(tmpdir(), 'cf-move-stub-'));
    try {
      writeFileSync(join(work, 'stub.mjs'), stub);
      const config = join(work, 'wrangler.json');
      writeFileSync(config, JSON.stringify({name, main: 'stub.mjs', compatibility_date: '2025-04-12', account_id: target.id,
        workers_dev: false, preview_urls: false, observability: {enabled: false}}));
      wrangler('target', ['deploy', '--config', config]);
      log(`bootstrap: created ${name} as a stub.`);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }
  }
  log(`bootstrap: ${missing.length} Worker(s) created, ${inventory.workers.length - missing.length} already in the target.`);
  return missing;
}

/**
 * Logs each target zone's status and asks Cloudflare to re-check the nameservers of a zone that is still pending:
 * after a registrar move a zone activates on Cloudflare's own schedule, and a pending zone serves nothing through the
 * proxy. Never fatal: the check is rate limited, and a zone activates without it too.
 */
export async function checkZones(target: Cloudflare, zoneMap: ZoneMap, log: (line: string) => void) {
  const pending: string[] = [];
  for (const {name, id} of Object.values(zoneMap)) {
    const zone = await target.get<Item>('/zones/' + segment(id));
    if (zone.status === 'active') continue;
    pending.push(name);
    const asked = await target.write('PUT', '/zones/' + segment(id) + '/activation_check').then(() => true, () => false);
    log(`zones: ${name} is ${zone.status}; activation check ${asked ? 'requested' : 'not accepted (rate limited or already queued)'}.`);
  }
  log(`zones: ${Object.keys(zoneMap).length - pending.length} active, ${pending.length} not yet active.`);
  return pending;
}

type Domain = {id?: string; hostname: string; service: string; zone_id?: string; environment?: string};

/**
 * Attaches every custom domain the source Workers of this environment hold to the Worker of the same name in the
 * target. Many production hostnames were attached in the dashboard, not in a Wrangler config, so a deploy alone does
 * not bring them back. A hostname another target Worker holds is never moved. One refused hostname (a zone that is
 * not active yet) does not stop the others: every hostname is tried, then the step fails naming the ones left.
 * Safe to repeat.
 */
export async function attachDomains(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, zoneMap: ZoneMap,
  log: (line: string) => void) {
  const workers = new Set(inventory.workers.map(worker => worker.name));
  const wanted = ((dashboard.results.workerDomains ?? []) as Item[]).map(row => ({
    hostname: String(row.hostname).toLowerCase(), service: String(row.service), zone: zoneMap[String(row.zone_id)],
  })).filter(row => workers.has(row.service) && envOfHost(row.hostname) === inventory.env);
  const path = target.account + '/workers/domains';
  const held = await target.list<Domain>(path, {per_page: 100});
  const exists = new Map<string, boolean>();
  const failed: string[] = [];
  let attached = 0;
  let kept = 0;
  for (const row of wanted) {
    if (!row.zone) throw new Error('No target zone for the custom domain ' + row.hostname);
    const current = held.find(item => item.hostname === row.hostname);
    if (current?.service === row.service) {
      kept++;
      continue;
    }
    if (current) throw new Error(`${row.hostname} is attached to another target Worker (${current.service})`);
    if (!exists.has(row.service)) exists.set(row.service, Boolean(await target.optional(scriptPath(target, row.service) + '/settings')));
    if (!exists.get(row.service)) throw new Error(`${row.service} does not exist in the target. Run bootstrap-workers first.`);
    try {
      await target.write('PUT', path, {hostname: row.hostname, service: row.service, environment: 'production', zone_id: row.zone.id});
      log(`domains: ${row.hostname} attached to ${row.service}.`);
      attached++;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      failed.push(row.hostname);
      log(`domains: ${row.hostname} was refused (HTTP ${error.status}, zone ${row.zone.name}).`);
    }
  }
  log(`domains: ${attached} attached, ${kept} already in place, ${failed.length} refused.`);
  if (failed.length) throw new Error('Custom domains not attached yet: ' + failed.join(', ') + '. Run attach-domains again once their zone is active.');
  return attached;
}
