import { Cloudflare, segment } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import type { Inventory } from './inventory.ts';
import { requireId, type IdMap } from './provision.ts';

type Bundle = { store: Record<string, string>; worker: Record<string, Record<string, string>> };

function valueAt(values: Record<string, string>, name: string) {
  if (!Object.hasOwn(values, name) || typeof values[name] !== 'string') {
    throw new Error('Missing authoritative secret input for ' + name);
  }
  return values[name];
}

export async function seedSecrets(target: Cloudflare, inventory: Inventory, dashboard: Dashboard, map: IdMap, bundle: Bundle, storeOnly = false) {
  if (!bundle?.store || !bundle?.worker) throw new Error('Invalid owner-supplied secrets bundle');
  const writes: {path: string; method: 'PUT' | 'POST' | 'PATCH'; body: unknown}[] = [];
  for (const r of inventory.resources.filter(r => r.kind === 'store')) {
    const path = target.account + '/secrets_store/stores/' + segment(map.ids[r.id!] ?? '') + '/secrets';
    const source = dashboard.results['store/' + r.name] as Item[];
    const names = new Set(inventory.workers.flatMap(worker => worker.storeSecrets).filter(Boolean) as string[]);
    const selected = source.filter(row => names.has(String(row.name)));
    for (const name of names) {
      if (!selected.some(row => row.name === name)) throw new Error('Source inventory is missing a bound Secrets Store name: ' + name);
    }
    const existing = await target.list<Item>(path, {per_page: 50});
    for (const row of selected) {
      const name = requireId(row, 'name');
      const value = valueAt(bundle.store, name);
      const found = existing.find(other => other.name === name);
      writes.push(found
        ? {method: 'PATCH', path: path + '/' + segment(requireId(found, 'id')), body: {value}}
        : {method: 'POST', path, body: [{name, value, scopes: row.scopes}]});
    }
  }
  for (const worker of storeOnly ? [] : inventory.workers) {
    const names = dashboard.results['workerSecrets/' + worker.name] as Item[];
    for (const row of names) {
      const name = requireId(row, 'name');
      writes.push({
        method: 'PUT',
        path: target.account + '/workers/scripts/' + segment(worker.name) + '/secrets',
        body: {name, text: valueAt(bundle.worker[worker.name] ?? {}, name), type: 'secret_text'},
      });
    }
  }
  for (const write of writes) await target.write(write.method, write.path, write.body);
}
