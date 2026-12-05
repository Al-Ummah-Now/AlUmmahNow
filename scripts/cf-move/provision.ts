import { Cloudflare, segment } from './cloudflare.ts';
import { classifyIssues, type Dashboard, type Item } from './discovery.ts';
import type { Environment, Inventory } from './inventory.ts';

export type IdMap = {
  version: 1;
  env: Environment;
  sourceAccount: string;
  targetAccount: string;
  ids: Record<string, string>;
  queues: Record<string, string>;
  widgets: Record<string, string>;
};

/** Copies the listed fields that have a value. Null means "not set" in a read and is rejected by most create calls. */
export function pick(row: Item, keys: string[]): Item {
  return Object.fromEntries(keys.filter(key => row[key] !== undefined && row[key] !== null).map(key => [key, row[key]]));
}

export async function ensureNamed<T extends Item>(
  rows: T[], field: string, name: string, create: () => Promise<T>,
): Promise<T> {
  const matches = rows.filter(row => row[field] === name);
  if (matches.length > 1) throw new Error('Duplicate target resource: ' + name);
  if (matches[0]) return matches[0];
  const row = await create();
  rows.push(row);
  return row;
}

export function requireId(row: Item, key: string) {
  const value = row[key];
  if (typeof value !== 'string' || !value) throw new Error('Cloudflare response missing ' + key);
  return value;
}

/**
 * `fresh` (QA and stage brought up empty, cli.ts): the inventory is the configs as they are now, so a resource that
 * joined them after the snapshot has no source settings; it is created with Cloudflare's defaults instead of failing.
 */
export async function provision(target: Cloudflare, i: Inventory, dashboard: Dashboard, {fresh = false} = {}): Promise<IdMap> {
  if (target.id === dashboard.sourceAccount) throw new Error('Target must be a separate account');
  // Permission-gated reads (rulesets, page rules, email routing, Access) do not affect provisioning; dns-prepare and the
  // cutover preflight hold on those. Any other discovery failure blocks.
  if (classifyIssues(dashboard).blocking.length) throw new Error('Resolve blocking source discovery issues before provisioning');
  const a = target.account;
  const map: IdMap = {version: 1, env: i.env, sourceAccount: dashboard.sourceAccount, targetAccount: target.id, ids: {}, queues: {}, widgets: {}};
  const d1 = await target.list<Item>(a + '/d1/database', {per_page: 50});
  const kv = await target.list<Item>(a + '/storage/kv/namespaces', {per_page: 50});
  const queues = await target.list<Item>(a + '/queues', {per_page: 50});
  const stores = await target.list<Item>(a + '/secrets_store/stores', {per_page: 50});
  if (stores.some(row => row.name !== 'al-ummah-now')) throw new Error('Target account already has a store under another name');
  const sourceQueues = dashboard.results.queues as Item[];
  const approvedQueues = new Set(i.resources.filter(r => r.kind === 'queue').map(r => r.name));
  for (const r of i.resources) {
    if (r.kind === 'd1') {
      const path = a + '/d1/database';
      const settings = (dashboard.results['d1/' + r.name] ?? (fresh ? {} : undefined)) as Item;
      const row = await ensureNamed(d1, 'name', r.name, () =>
        target.write('POST', path, {name: r.name, ...pick(settings, ['jurisdiction'])}));
      map.ids[r.id!] = requireId(row, 'uuid');
    }
    if (r.kind === 'kv') {
      const title = `al-ummah-now-${i.env}-${r.name.toLowerCase().replaceAll('_', '-')}`;
      const path = a + '/storage/kv/namespaces';
      const row = await ensureNamed(kv, 'title', title, () => target.write('POST', path, {title}));
      map.ids[r.id!] = requireId(row, 'id');
    }
    if (r.kind === 'queue') {
      const path = a + '/queues';
      const row = await ensureNamed(queues, 'queue_name', r.name, () => target.write('POST', path, {queue_name: r.name}));
      const id = requireId(row, 'queue_id');
      map.queues[r.name] = id;
      const sourceQueue = sourceQueues.find(q => q.queue_name === r.name) ?? (fresh ? {} : undefined);
      if (!sourceQueue) throw new Error('Missing source queue metadata for ' + r.name);
      const settings = pick((sourceQueue.settings ?? {}) as Item, ['message_retention_period', 'delivery_delay']);
      const current = (row.settings ?? {}) as Item;
      if (Object.entries(settings).some(([key, value]) => current[key] !== value)) {
        await target.write('PATCH', path + '/' + segment(id), {settings});
      }
    }
    if (r.kind === 'store') {
      const path = a + '/secrets_store/stores';
      const row = await ensureNamed(stores, 'name', 'al-ummah-now', () => target.write('POST', path, {name: 'al-ummah-now'}));
      map.ids[r.id!] = requireId(row, 'id');
    }
    if (r.kind === 'r2') {
      const path = a + '/r2/buckets';
      const bucket = path + '/' + segment(r.name);
      const headers = r.jurisdiction ? {'cf-r2-jurisdiction': r.jurisdiction} : undefined;
      if (!await target.optional(bucket, headers)) await target.write('POST', path, {name: r.name}, headers);
      for (const key of ['cors', 'lifecycle', 'lock']) {
        const setting = dashboard.results[`r2/${r.name}/${key}`] as Item | undefined;
        if (r.policy === 'preserve' && (key === 'lifecycle' || key === 'lock')) continue;
        if (Array.isArray(setting?.rules) && setting.rules.length) {
          await target.write('PUT', bucket + '/' + key, {rules: setting.rules}, headers);
        }
      }
      if (r.policy === 'preserve') {
        const sourceLock = dashboard.results[`r2/${r.name}/lock`] as Item | null;
        if (!sourceLock || !Array.isArray(sourceLock.rules)) throw new Error('Evidence retention settings are unreadable for ' + r.name);
        await ensureEvidenceLock(target, bucket + '/lock', sourceLock.rules as Item[], headers);
      }
      const notifications = dashboard.results[`r2/${r.name}/notifications`] as {queues?: {queueName: string}[]} | undefined;
      if (notifications?.queues?.some(queue => !approvedQueues.has(queue.queueName))) {
        throw new Error('Unmapped R2 notification recipient for ' + r.name);
      }
    }
  }
  const widgets = await target.list<Item>(a + '/challenges/widgets', {per_page: 50});
  for (const widget of dashboard.results.turnstile as Item[]) {
    const sitekey = requireId(widget, 'sitekey');
    const name = requireId(widget, 'name');
    const row = await ensureNamed(widgets, 'name', name, () => target.write('POST', a + '/challenges/widgets',
      pick(widget, ['name', 'domains', 'mode', 'region', 'clearance_level', 'offlabel'])));
    map.widgets[sitekey] = requireId(row, 'sitekey');
  }
  return map;
}

export async function activateR2(target: Cloudflare, entries: {inventory: Inventory; dashboard: Dashboard}[], maps: IdMap[],
  zoneMap: Record<string, {name: string; id: string}>) {
  for (const [index, {inventory, dashboard}] of entries.entries()) {
    const map = maps[index];
    for (const r of inventory.resources.filter(r => r.kind === 'r2')) {
      const bucket = target.account + '/r2/buckets/' + segment(r.name);
      const headers = r.jurisdiction ? {'cf-r2-jurisdiction': r.jurisdiction} : undefined;
      const configuration = dashboard.results[`r2/${r.name}/notifications`] as {queues?: {queueName: string; rules: Item[]}[]} | null;
      for (const queue of configuration?.queues ?? []) {
        const id = map.queues[queue.queueName];
        if (!id) throw new Error('Unmapped target queue for R2 notification');
        const path = target.account + '/event_notifications/r2/' + segment(r.name) + '/configuration/queues/' + segment(id);
        await target.write('PUT', path, {rules: queue.rules.map(rule => pick(rule, ['actions', 'description', 'prefix', 'suffix']))}, headers);
      }
      const domains = dashboard.results[`r2/${r.name}/domains/custom`] as {domains?: Item[]} | null;
      for (const domain of domains?.domains ?? []) {
        if (r.policy === 'preserve') throw new Error('Evidence buckets must remain private');
        const zone = zoneMap[String(domain.zoneId)] ??
          Object.values(zoneMap).find(candidate => String(domain.domain).endsWith('.' + candidate.name) || domain.domain === candidate.name);
        if (!zone) throw new Error('Unmapped target zone for an R2 custom domain');
        const hostname = requireId(domain, 'domain');
        const path = bucket + '/domains/custom';
        const existing = await target.optional<Item>(path + '/' + segment(hostname), headers);
        if (existing) {
          if (existing.zoneId !== zone.id || existing.enabled !== domain.enabled) {
            throw new Error('R2 custom domain differs from source configuration');
          }
          continue;
        }
        await target.write('POST', path, {...pick(domain, ['domain', 'enabled', 'ciphers', 'minTLS']), zoneId: zone.id}, headers);
      }
      const managed = dashboard.results[`r2/${r.name}/domains/managed`] as {enabled?: boolean} | null;
      if (managed?.enabled && !(inventory.env === 'prod' && r.name === 'videos')) {
        throw new Error('Public r2.dev URL requires application configuration review for ' + r.name);
      }
      if (managed?.enabled && inventory.env === 'prod' && r.name === 'videos') {
        const current = await target.optional<{enabled?: boolean}>(bucket + '/domains/managed', headers);
        if (current?.enabled) throw new Error('Target videos bucket exposes an unapproved public r2.dev domain');
      }
    }
  }
}


export async function ensureEvidenceLock(target: Cloudflare, path: string, sourceRules: Item[], headers?: HeadersInit) {
  const oneYear = 365 * 24 * 60 * 60;
  const floor = {id: 'cf-move-evidence-minimum-retention', enabled: true, prefix: '',
    condition: {type: 'Age', maxAgeSeconds: oneYear}};
  const current = (await target.optional<{rules: Item[]}>(path, headers))?.rules ?? [];
  if (!Array.isArray(current)) throw new Error('Target evidence lock rules are unreadable');
  const merged = new Map<string, Item>();
  for (const rule of [...sourceRules, ...current]) {
    const id = requireId(rule, 'id');
    if (merged.has(id) && JSON.stringify(merged.get(id)) !== JSON.stringify(rule)) {
      throw new Error('Conflicting evidence retention rule ' + id);
    }
    merged.set(id, rule);
  }
  const existingFloor = merged.get(floor.id);
  if (existingFloor) {
    const condition = existingFloor.condition as Item | undefined;
    if (!existingFloor.enabled || existingFloor.prefix ||
        (condition?.type !== 'Indefinite' && (condition?.type !== 'Age' || Number(condition?.maxAgeSeconds) < oneYear))) {
      throw new Error('Target evidence retention floor needs review');
    }
  } else {
    merged.set(floor.id, floor);
  }
  if (merged.size !== current.length) await target.write('PUT', path, {rules: [...merged.values()]}, headers);
}
