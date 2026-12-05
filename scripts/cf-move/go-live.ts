import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cloudflare, segment } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { ZoneMap } from './dns.ts';
import { envOfHost } from './interim.ts';
import type { Inventory } from './inventory.ts';
import type { Side } from './relay.ts';

// Going live in the target one environment at a time, outside the account-wide cutover. The registrar move happened
// before the cutover, so production is brought up first: its Workers are created as stubs, its hostnames are attached
// to them, the plain secrets are generated, and the deploy workflow (cf-move-deploy.yml) then replaces each stub with
// the real Worker.

export const goLivePhases = ['bootstrap-workers', 'attach-domains', 'rotate-plain-secrets', 'enable-target-writes',
  'recreate-hostnames', 'resume-target', 'bridge-source-queues'] as const;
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

type Domain = {id?: string; hostname: string; service: string; zone_id?: string; environment?: string};

/**
 * Attaches every custom domain the source Workers of this environment hold to the Worker of the same name in the
 * target. Many production hostnames were attached in the dashboard, not in a Wrangler config, so a deploy alone does
 * not bring them back. A hostname another target Worker holds is an error. Safe to repeat.
 */
export async function attachDomains(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, zoneMap: ZoneMap,
  log: (line: string) => void) {
  const workers = new Set(inventory.workers.map(worker => worker.name));
  const wanted = ((dashboard.results.workerDomains ?? []) as Item[]).map(row => ({
    hostname: String(row.hostname).toLowerCase(), service: String(row.service), zone: zoneMap[String(row.zone_id)],
  })).filter(row => workers.has(row.service) && envOfHost(row.hostname) === inventory.env);
  const path = target.account + '/workers/domains';
  const held = await target.list<Domain>(path, {per_page: 100});
  let attached = 0;
  for (const row of wanted) {
    if (!row.zone) throw new Error('No target zone for the custom domain ' + row.hostname);
    const current = held.find(item => item.hostname === row.hostname);
    if (current?.service === row.service) continue;
    if (current) throw new Error(`${row.hostname} is attached to another target Worker (${current.service})`);
    if (!(await target.optional(scriptPath(target, row.service) + '/settings'))) {
      throw new Error(`${row.service} does not exist in the target. Run bootstrap-workers first.`);
    }
    await target.write('PUT', path, {hostname: row.hostname, service: row.service, environment: 'production', zone_id: row.zone.id});
    log(`domains: ${row.hostname} attached to ${row.service}.`);
    attached++;
  }
  log(`domains: ${attached} attached, ${wanted.length - attached} already in place.`);
  return attached;
}
