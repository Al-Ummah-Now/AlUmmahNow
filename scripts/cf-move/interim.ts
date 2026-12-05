import { existsSync } from 'node:fs';
import { Resolver, resolve4 } from 'node:dns/promises';
import { join } from 'node:path';
import { ApiError, Cloudflare, segment } from './cloudflare.ts';
import type { Dashboard, Item } from './discovery.ts';
import { interimComment, selectedZones } from './dns.ts';
import { readJson, writeJson } from './files.ts';
import { type Environment, environments, zones } from './inventory.ts';
import { pick, requireId } from './provision.ts';

// Interim DNS for a registrar move that happened before the target serves anything. The registry already delegates
// to the target zones, which hold no address for the hostnames Workers serve (those records appear only when a
// Worker attaches its custom domain or route). Until then each such hostname gets DNS-only A and AAAA records in the
// target zone that carry the addresses the source zone answers with, so visitors still reach Cloudflare's edge, which
// still maps the hostname to the source zone and its Workers. Every record created here is written to the private
// state at once, and the cutover deletes an environment's interim records before that environment deploys.

export const interimPath = (directory: string) => join(directory, 'dns-interim.json');
const placeholders = ['192.0.2.', '198.51.100.', '203.0.113.', '100::'];
const addressTypes = ['A', 'AAAA', 'CNAME'];

type Created = {zone: string; zoneId: string; id: string; name: string; type: string; env: Environment};
type Displaced = {zone: string; zoneId: string; name: string; env: Environment; record: Item};
export type InterimState = {version: 1; records: Created[]; displaced: Displaced[]};
export type Addresses = {A: string[]; AAAA: string[]};
export type Resolve = (zone: string, name: string) => Promise<Addresses>;

export function loadInterim(directory: string): InterimState {
  return existsSync(interimPath(directory)) ? readJson<InterimState>(interimPath(directory)) : {version: 1, records: [], displaced: []};
}

/** QA and stage hostnames carry their environment as a label (videos.api.qa.…, *.stage.…); everything else is production. */
export function envOfHost(name: string): Environment {
  const labels = name.toLowerCase().split('.');
  return labels.includes('qa') ? 'qa' : labels.includes('stage') ? 'stage' : 'prod';
}

/** Every hostname the source zones serve through Cloudflare's proxy: Worker and R2 custom domains, routes and proxied origins. */
export function interimHosts(snapshot: Dashboard) {
  const hosts: {zone: string; name: string}[] = [];
  for (const zone of zones) {
    const records = snapshot.results[zone + '/dns'];
    for (const record of (Array.isArray(records) ? records : []) as Item[]) {
      const name = String(record.name).toLowerCase();
      if (!record.proxied || !addressTypes.includes(String(record.type))) continue;
      if (!hosts.some(host => host.name === name)) hosts.push({zone, name});
    }
  }
  return hosts;
}

/** Asks the source zone's own nameservers, which keep answering with the edge addresses while that zone exists. */
export function sourceResolver(snapshot: Dashboard): Resolve {
  const resolvers = new Map<string, Promise<Resolver>>();
  const forZone = (zone: string) => {
    let resolver = resolvers.get(zone);
    if (!resolver) {
      resolver = (async () => {
        const row = (snapshot.results.zones as Item[]).find(item => item.name === zone);
        const names = Array.isArray(row?.name_servers) ? row!.name_servers.map(String) : [];
        if (!names.length) throw new Error('Source nameservers are missing from the snapshot for ' + zone);
        const addresses = (await Promise.all(names.map(name => resolve4(name)))).flat();
        const created = new Resolver({timeout: 5000, tries: 3});
        created.setServers(addresses);
        return created;
      })();
      resolvers.set(zone, resolver);
    }
    return resolver;
  };
  const none = (error: unknown) => {
    if (['ENODATA', 'ENOTFOUND'].includes(String((error as {code?: string}).code))) return [] as string[];
    throw new Error('The source nameservers did not answer for an interim hostname');
  };
  return async (zone, name) => {
    const resolver = await forZone(zone);
    return {A: await resolver.resolve4(name).catch(none), AAAA: await resolver.resolve6(name).catch(none)};
  };
}

type Options = {only?: string[]; log?: (line: string) => void};

/**
 * Creates the interim records. Idempotent: a hostname already recorded is left alone. A hostname whose target records
 * are real origins (a proxied CNAME to an external host) is kept as imported. An originless placeholder that only a
 * Worker route can serve is set aside in the state and restored by removeInterim.
 */
export async function applyInterim(target: Cloudflare, snapshot: Dashboard, directory: string, resolve: Resolve, options: Options = {}) {
  const log = options.log ?? (line => void process.stdout.write(line + '\n'));
  if (snapshot.sourceAccount === target.id) throw new Error('Interim DNS requires a distinct source account');
  const state = loadInterim(directory);
  const save = () => writeJson(interimPath(directory), state);
  const targetZones = await selectedZones(target);
  const wanted = interimHosts(snapshot).filter(host => !options.only || options.only.includes(host.name));
  if (options.only && wanted.length !== options.only.length) throw new Error('A requested interim hostname is not a proxied source hostname');
  const listed = new Map<string, Item[]>();
  let created = 0;
  for (const {zone, name} of wanted) {
    if (state.records.some(record => record.name === name)) continue;
    const row = targetZones.find(item => item.name === zone);
    if (!row) throw new Error('Target zone is missing: ' + zone);
    const zoneId = requireId(row, 'id');
    const path = '/zones/' + segment(zoneId) + '/dns_records';
    if (!listed.has(zone)) listed.set(zone, await target.list<Item>(path, {per_page: 50}));
    const existing = listed.get(zone)!.filter(record => String(record.name).toLowerCase() === name && addressTypes.includes(String(record.type)));
    if (existing.some(record => !placeholders.some(prefix => String(record.content).startsWith(prefix)))) {
      log(`interim: ${name} kept as it is (the target zone already holds an origin for it).`);
      continue;
    }
    // One hostname the source no longer answers for must not stop the others.
    const addresses = await resolve(zone, name).catch(() => undefined);
    if (!addresses || (!addresses.A.length && !addresses.AAAA.length)) {
      log(`interim: ${name} skipped (the source nameservers ${addresses ? 'return no address' : 'did not answer'}).`);
      continue;
    }
    for (const record of existing) {
      // Recorded before it is deleted, so a run that dies in between can still restore it.
      state.displaced.push({zone, zoneId, name, env: envOfHost(name), record: pick(record,
        ['type', 'name', 'content', 'data', 'priority', 'proxied', 'ttl', 'comment', 'tags', 'settings'])});
      save();
      await target.write('DELETE', path + '/' + segment(requireId(record, 'id')));
    }
    for (const type of ['A', 'AAAA'] as const) {
      for (const content of addresses[type]) {
        const made = await target.write<Item>('POST', path, {type, name, content, ttl: 60, proxied: false, comment: interimComment});
        state.records.push({zone, zoneId, id: requireId(made, 'id'), name, type, env: envOfHost(name)});
        save();
        created++;
      }
    }
    log(`interim: ${name} points at the source edge (${addresses.A.length} A, ${addresses.AAAA.length} AAAA` +
      `${existing.length ? `, ${existing.length} placeholder record(s) set aside` : ''}).`);
  }
  save();
  log(`interim: ${created} record(s) created; ${state.records.length} interim record(s) in place.`);
  return state;
}

/**
 * Deletes the interim records of the given environments (all when none is given) and restores the placeholder records
 * they replaced. Safe to repeat: a record that is already gone counts as deleted.
 */
export async function removeInterim(target: Cloudflare, directory: string, selected: readonly Environment[] = environments,
  log: (line: string) => void = line => void process.stdout.write(line + '\n')) {
  if (!existsSync(interimPath(directory))) return {deleted: 0, restored: 0};
  const state = loadInterim(directory);
  const save = () => writeJson(interimPath(directory), state);
  let deleted = 0;
  let restored = 0;
  for (const record of state.records.filter(item => selected.includes(item.env))) {
    try {
      await target.write('DELETE', '/zones/' + segment(record.zoneId) + '/dns_records/' + segment(record.id));
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
    state.records.splice(state.records.indexOf(record), 1);
    save();
    deleted++;
  }
  for (const item of state.displaced.filter(row => selected.includes(row.env))) {
    const path = '/zones/' + segment(item.zoneId) + '/dns_records';
    const present = (await target.list<Item>(path, {per_page: 50, name: item.name, type: String(item.record.type)}))
      .some(row => row.content === item.record.content);
    if (!present) await target.write('POST', path, item.record);
    state.displaced.splice(state.displaced.indexOf(item), 1);
    save();
    restored++;
  }
  if (deleted || restored) log(`interim: ${deleted} record(s) deleted, ${restored} placeholder record(s) restored (${selected.join(', ')}).`);
  return {deleted, restored};
}

/** The cutover phase that first deploys each environment to the target. Its interim records go right before it. */
export const deployPhase = {qa: 'merge-configs', stage: 'stage-deploy-e2e', prod: 'production-release'} as const;

/**
 * Wraps the cutover phases so each environment's interim records are deleted before the phase that deploys it:
 * a Worker cannot attach a custom domain to a hostname that still holds a hand-made record. A failed removal
 * stops the phase before anything deploys.
 */
export function removeInterimBeforeDeploy<T extends Record<string, () => Promise<void | 'paused'>>>(
  tasks: T, remove: (selected: Environment) => Promise<unknown>): T {
  const wrapped = {...tasks};
  for (const selected of environments) {
    const phase = deployPhase[selected] as keyof T;
    const run = tasks[phase];
    wrapped[phase] = (async () => {
      await remove(selected);
      return run();
    }) as T[keyof T];
  }
  return wrapped;
}
