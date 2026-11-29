import { Cloudflare, segment } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { Inventory } from './inventory.ts';
import { requireId, type IdMap } from './provision.ts';

type Bundle = { store: Record<string, string> };

function valueAt(values: Record<string, string>, name: string) {
  if (!Object.hasOwn(values, name) || typeof values[name] !== 'string') {
    throw new Error('Missing authoritative secret input for ' + name);
  }
  return values[name];
}

function stores(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, map: IdMap) {
  if (target.id !== map.targetAccount || target.id === dashboard.sourceAccount || map.sourceAccount !== dashboard.sourceAccount) {
    throw new Error('Secrets Store map must match the dedicated target and source inventory');
  }
  const bound = new Set(inventory.workers.flatMap(worker => worker.storeSecrets).filter((name): name is string => Boolean(name)));
  const scope = inventory.resources.filter(resource => resource.kind === 'store').map(resource => {
    const id = resource.id && map.ids[resource.id];
    if (!id || id === resource.id) throw new Error('Missing distinct target Secrets Store ID');
    const source = dashboard.results['store/' + resource.name];
    if (!Array.isArray(source) || !source.length) throw new Error('Source Secrets Store metadata is missing');
    const rows = (source as Item[]).map(row => ({name: requireId(row, 'name'), row}));
    if (new Set(rows.map(row => row.name)).size !== rows.length) throw new Error('Source Secrets Store names are ambiguous');
    return {path: target.account + '/secrets_store/stores/' + segment(id) + '/secrets', rows};
  });
  const listed = new Set(scope.flatMap(store => store.rows.map(row => row.name)));
  for (const name of bound) {
    if (!listed.has(name)) throw new Error('Source inventory is missing a bound Secrets Store name: ' + name);
  }
  return scope;
}

/** Metadata can establish coverage, including unbound names, without accessing stored values. */
export async function verifyStoreNames(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, map: IdMap) {
  for (const {path, rows} of stores(target, inventory, dashboard, map)) {
    const names = new Set((await target.list<Item>(path, {per_page: 50}))
      .filter(row => row.status === 'active').map(row => row.name));
    const missing = rows.filter(row => !names.has(row.name)).map(row => row.name);
    if (missing.length) throw new Error('Target Secrets Store entries missing or inactive: ' + missing.join(', '));
  }
}

export async function seedSecrets(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, map: IdMap, bundle: Bundle) {
  if (!bundle?.store) throw new Error('Invalid protected Secrets Store bundle');
  const writes: {path: string; method: 'POST' | 'PATCH'; body: unknown}[] = [];
  for (const {path, rows} of stores(target, inventory, dashboard, map)) {
    const existing = await target.list<Item>(path, {per_page: 50});
    for (const {name, row} of rows) {
      const value = valueAt(bundle.store, name);
      const found = existing.find(other => other.name === name);
      writes.push(found
        ? {method: 'PATCH', path: path + '/' + segment(requireId(found, 'id')), body: {value, scopes: row.scopes}}
        : {method: 'POST', path, body: [{name, value, scopes: row.scopes ?? undefined}]});
    }
  }
  for (const write of writes) await target.write(write.method, write.path, write.body);
}
