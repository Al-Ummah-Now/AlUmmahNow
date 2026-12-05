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

const stub = "export default {fetch() {return new Response('This service is moving and will be back shortly.', " +
  "{status: 503, headers: {'retry-after': '120', 'cache-control': 'no-store'}});}};\n";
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
