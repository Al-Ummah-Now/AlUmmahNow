import { join } from 'node:path';
import { seal } from '../ops/seal.ts';
import type { Dashboard, Item } from './discovery.ts';
import { writeJson } from './files.ts';
import type { Inventory } from './inventory.ts';

// The private snapshot holds names, IDs and configuration the later steps read (DNS records, rulesets, queues,
// store names). It holds no secret values: Cloudflare never returns them and Turnstile secrets are dropped at
// discovery. Results that can hold personal data the steps never read (Email Routing rules and catch-all
// recipients, Access apps and policies) are sealed to the ops-report key and replaced by counts.

const sensitive = /(?:^access$|\/emailRules$|\/emailCatchAll$)/;

export function splitSensitive(dashboard: Dashboard) {
  const readable: Record<string, unknown> = {};
  const sealed: Record<string, unknown> = {};
  for (const [label, value] of Object.entries(dashboard.results)) {
    if (sensitive.test(label) && value !== null && value !== undefined) {
      sealed[label] = value;
      readable[label] = Array.isArray(value)
        ? value.map(row => ({id: (row as Item).id, enabled: (row as Item).enabled, priority: (row as Item).priority, sealed: true}))
        : {sealed: true};
    } else {
      readable[label] = value;
    }
  }
  return {dashboard: {...dashboard, results: readable}, sealed};
}

/** Labels a zone's absence makes unreadable: a new snapshot's issue on one of them says nothing new. */
function zoneBound(label: string, zones: readonly string[]) {
  return label === 'zones' || label === 'workerDomains' || zones.some(zone => label === zone || label.startsWith(zone + '/')) ||
    /^r2\/.+\/domains\/(?:custom|managed)$/.test(label);
}

/**
 * A snapshot taken of a frozen environment, or after the registrar move. A frozen source shows cleared cron
 * schedules, paused queues and the bridge Worker as their consumer, which the resume and a thaw must not take for
 * the real settings; and once the zones have left the source account it no longer shows DNS records, rules, Worker
 * custom domains or R2 custom domains. So everything the earlier snapshot recorded stays as it is, with its reviewed
 * issues, and the new snapshot only adds what the earlier one lacks: the Workers, queues, buckets and namespaces
 * that joined the configs since. Undefined while the environment is not frozen and the source still holds every
 * zone: the new snapshot then stands on its own.
 */
export function keepZoneBound(earlier: Dashboard, fresh: Dashboard, zones: readonly string[], frozen = false): Dashboard | undefined {
  if (earlier.sourceAccount !== fresh.sourceAccount) throw new Error('The earlier snapshot belongs to another source account');
  const listed = Array.isArray(fresh.results.zones) ? (fresh.results.zones as Item[]).map(zone => String(zone.name)) : [];
  // A moved zone stays listed in the source account for a while, records and all (run 47542686052, 2026-12-05), so
  // a frozen environment is the surer sign that the source no longer shows the settings production ran with.
  if (!frozen) {
    if (zones.every(zone => listed.includes(zone))) return undefined;
    if (listed.length) throw new Error('The source account holds some of the zones and not others: ' + listed.join(', '));
  }
  const results: Record<string, unknown> = {...fresh.results, ...earlier.results};
  // Which Workers the configs leave out is a fact about the configs of today.
  if ('unmatchedWorkers' in fresh.results) results.unmatchedWorkers = fresh.results.unmatchedWorkers;
  const before = Array.isArray(earlier.results.queues) ? earlier.results.queues as Item[] : [];
  const now = Array.isArray(fresh.results.queues) ? fresh.results.queues as Item[] : [];
  results.queues = [...before, ...now.filter(queue => !before.some(row => row.queue_name === queue.queue_name))];
  const known = new Set([...Object.keys(earlier.results), ...earlier.issues.map(issue => issue.label)]);
  const issues = [...earlier.issues, ...fresh.issues.filter(issue => !known.has(issue.label) && !zoneBound(issue.label, zones))];
  return {sourceAccount: fresh.sourceAccount, collectedAt: fresh.collectedAt, results, issues};
}

/** The resources and Workers an earlier inventory holds and a new one lacks: a refresh must only ever add. */
export function droppedFromInventory(earlier: Inventory, fresh: Inventory) {
  const key = (resource: {kind: string; name: string}) => resource.kind + ' ' + resource.name;
  const have = new Set(fresh.resources.map(key));
  const workers = new Set(fresh.workers.map(worker => worker.name));
  return [...earlier.resources.filter(resource => !have.has(key(resource))).map(key),
    ...earlier.workers.filter(worker => !workers.has(worker.name)).map(worker => 'config of ' + worker.name)];
}

/** With `merged` the sealed file is left as it is: a merged snapshot carries the earlier snapshot's sealed results as counts only. */
export function privateSnapshot(directory: string, i: Inventory, dashboard: Dashboard, bound: Set<string | undefined>, merged = false) {
  const {dashboard: readable, sealed} = splitSensitive(dashboard);
  const storeScope = i.resources.filter(resource => resource.kind === 'store').map(resource => ({
    store: resource.name,
    unreferencedNames: (dashboard.results['store/' + resource.name] as {name?: string}[] | undefined)
      ?.flatMap(row => row.name && !bound.has(row.name) ? [row.name] : []) ?? null,
  }));
  writeJson(join(directory, 'dashboard.private.json'), {inventory: i, dashboard: readable, storeScope});
  if (!merged && Object.keys(sealed).length) writeJson(join(directory, 'dashboard.sealed.json'), seal(JSON.stringify(sealed)));
}
