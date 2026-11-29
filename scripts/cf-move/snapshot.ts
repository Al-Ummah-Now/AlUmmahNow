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

export function privateSnapshot(directory: string, i: Inventory, dashboard: Dashboard, bound: Set<string | undefined>) {
  const {dashboard: readable, sealed} = splitSensitive(dashboard);
  const storeScope = i.resources.filter(resource => resource.kind === 'store').map(resource => ({
    store: resource.name,
    unreferencedNames: (dashboard.results['store/' + resource.name] as {name?: string}[] | undefined)
      ?.flatMap(row => row.name && !bound.has(row.name) ? [row.name] : []) ?? null,
  }));
  writeJson(join(directory, 'dashboard.private.json'), {inventory: i, dashboard: readable, storeScope});
  if (Object.keys(sealed).length) writeJson(join(directory, 'dashboard.sealed.json'), seal(JSON.stringify(sealed)));
}
