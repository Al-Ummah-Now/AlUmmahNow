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

/** Results that left the source account with its zones, or that only exist in sealed form: a later snapshot cannot read them again. */
function keptFromEarlier(label: string, zones: readonly string[]) {
  return label === 'zones' || label === 'workerDomains' || zones.some(zone => label === zone || label.startsWith(zone + '/')) ||
    /^r2\/.+\/domains\/(?:custom|managed)$/.test(label) || sensitive.test(label);
}

/**
 * A snapshot taken after the registrar move: the zones have left the source account, so the source no longer shows
 * DNS records, rules, Worker custom domains or R2 custom domains. The new snapshot brings the account's resources up
 * to date (Workers, queues, buckets and namespaces that joined the configs since), and everything the zones took with
 * them stays as the earlier snapshot recorded it, with its reviewed issues. Undefined while the source still holds
 * every zone: the new snapshot then stands on its own.
 */
export function keepZoneBound(earlier: Dashboard, fresh: Dashboard, zones: readonly string[]): Dashboard | undefined {
  if (earlier.sourceAccount !== fresh.sourceAccount) throw new Error('The earlier snapshot belongs to another source account');
  const listed = Array.isArray(fresh.results.zones) ? (fresh.results.zones as Item[]).map(zone => String(zone.name)) : [];
  if (zones.every(zone => listed.includes(zone))) return undefined;
  if (listed.length) throw new Error('The source account holds some of the zones and not others: ' + listed.join(', '));
  const results = {...fresh.results};
  for (const [label, value] of Object.entries(earlier.results)) {
    if (keptFromEarlier(label, zones)) results[label] = value;
  }
  const issues = [
    ...earlier.issues.filter(issue => keptFromEarlier(issue.label, zones)),
    ...fresh.issues.filter(issue => !keptFromEarlier(issue.label, zones)),
  ];
  return {sourceAccount: fresh.sourceAccount, collectedAt: fresh.collectedAt, results, issues};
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
