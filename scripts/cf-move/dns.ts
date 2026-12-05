import { ApiError, Cloudflare, segment, sleep } from './cloudflare.ts';
import { classifyIssues, managedRulesetIds, type Dashboard, type Item, type Resolutions } from './discovery.ts';
import { ensureNamed, pick, requireId } from './provision.ts';
import { zones } from './inventory.ts';

export type ZoneMap = Record<string, {name: string; id: string}>;
export type DnsReview = {
  skipRecords: string[];
  allowPlaceholderRecords?: string[];
  skipRulesets: string[];
  skipPageRules: string[];
  /** Reviewed resolutions for discovery issues that readable data cannot settle, keyed by issue label. */
  resolutions?: Resolutions;
};

export async function selectedZones(target: Cloudflare) {
  const rows = await target.list<Item>('/zones', {'account.id': target.id, per_page: 50});
  return rows.filter(row => zones.includes(String(row.name)) && (row.account as Item | undefined)?.id === target.id);
}

function stripDns(row: Item) {
  return pick(row, ['type', 'name', 'content', 'data', 'priority', 'proxied', 'ttl', 'comment', 'tags', 'settings']);
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}

function identical(a: Item, b: Item) {
  return Object.keys(a).every(key => stable(a[key]) === stable(b[key]));
}

/** A hand-made address record that stands in until the target serves the hostname (see interim.ts). */
export const interimComment = 'cf-move interim: source edge address';

/**
 * Creates or reuses the six target zones. A new zone starts pending (a pending zone does not affect the live source
 * zone). Once the registrar move has happened the zones are active, and they are reused as they are.
 */
export async function ensureZones(target: Cloudflare, snapshot: Dashboard): Promise<ZoneMap> {
  if (snapshot.sourceAccount === target.id) throw new Error('Zones must be prepared in a distinct target account');
  const records = await selectedZones(target);
  const map: ZoneMap = {};
  for (const name of zones) {
    const row = await ensureNamed(records, 'name', name, () =>
      target.write('POST', '/zones', {name, account: {id: target.id}, type: 'full'}));
    if (!['pending', 'initializing', 'active'].includes(String(row.status))) throw new Error('Target zone is neither pending nor active: ' + name);
    const source = (snapshot.results.zones as Item[]).find(zone => zone.name === name);
    if (!source) throw new Error('Missing source zone ' + name);
    map[requireId(source, 'id')] = {name, id: requireId(row, 'id')};
  }
  return map;
}

/** Hostnames whose address record Cloudflare creates itself when a Worker or R2 custom domain is attached. */
export function generatedHosts(snapshots: Dashboard[]) {
  const hosts = new Set<string>();
  for (const snapshot of snapshots) {
    for (const domain of (snapshot.results.workerDomains ?? []) as Item[]) hosts.add(String(domain.hostname));
    for (const [key, value] of Object.entries(snapshot.results)) {
      if (/^r2\/.+\/domains\/custom$/.test(key)) {
        for (const domain of ((value as Item | null)?.domains ?? []) as Item[]) hosts.add(String(domain.domain));
      }
    }
  }
  return hosts;
}

/**
 * Only the address record of a custom domain is generated. Other records on the same name (the apex MX, SPF and
 * verification TXT records) are ordinary records and must be imported.
 */
export function isGenerated(record: Item, hosts: Set<string>) {
  return ['A', 'AAAA', 'CNAME'].includes(String(record.type)) && hosts.has(String(record.name));
}

export async function prepareDns(target: Cloudflare, snapshots: Dashboard[], review: DnsReview,
  log: (line: string) => void = line => void process.stdout.write(line + '\n')): Promise<ZoneMap> {
  if (snapshots.some(d => d.sourceAccount === target.id)) throw new Error('DNS preparation requires a distinct source account');
  const open = snapshots.flatMap(d => classifyIssues(d, review.resolutions).open.map(issue => issue.label));
  if (open.length) throw new Error('DNS preparation requires every discovery issue resolved. Open: ' + [...new Set(open)].join(', '));
  const results = snapshots[0].results;
  const managed = managedRulesetIds(snapshots[0]);
  const map = await ensureZones(target, snapshots[0]);
  const records = await selectedZones(target);
  for (const name of zones) {
    const row = records.find(zone => zone.name === name);
    if (!row) throw new Error('Target zone disappeared: ' + name);
    const id = requireId(row, 'id');
    const path = '/zones/' + segment(id);
    const generated = generatedHosts(snapshots);
    const dns = await target.list<Item>(path + '/dns_records', {per_page: 50});
    for (const record of results[name + '/dns'] as Item[]) {
      if (review.skipRecords.includes(String(record.id)) || isGenerated(record, generated)) continue;
      if (record.type === 'SOA' || (record.type === 'NS' && record.name === name)) continue;
      if (record.proxied && (record.type === 'A' || record.type === 'AAAA') &&
          ['192.0.2.', '198.51.100.', '203.0.113.', '100::'].some(prefix => String(record.content).startsWith(prefix)) &&
          !review.allowPlaceholderRecords?.includes(String(record.id))) {
        throw new Error('Proxied placeholder DNS record requires explicit review in ' + name);
      }
      const data = stripDns(record);
      // The hostname holds interim records. Removing them restores the reviewed record they replaced.
      if (dns.some(row => row.name === data.name && row.comment === interimComment)) continue;
      const candidates = dns.filter(row => row.type === data.type && row.name === data.name);
      if (candidates.some(row => identical(data, row))) continue;
      if (candidates.some(row => row.content === data.content) || (candidates.length && record.type === 'CNAME')) {
        throw new Error('Conflicting target DNS record in ' + name + '. Reconcile the imported record first.');
      }
      const created = await target.write<Item>('POST', path + '/dns_records', data);
      dns.push(created);
    }
    const sourcePageRules = results[name + '/pageRules'];
    // Unreadable page rules reach this point only with a reviewed resolution ("none in effect").
    const pageRules = Array.isArray(sourcePageRules) && sourcePageRules.length ? await target.list<Item>(path + '/pagerules', {per_page: 50}) : [];
    for (const rule of (Array.isArray(sourcePageRules) ? sourcePageRules : []) as Item[]) {
      if (review.skipPageRules.includes(String(rule.id))) continue;
      const payload = pick(rule, ['targets', 'actions', 'priority', 'status']);
      if (pageRules.some(row => identical(payload, row))) continue;
      if (pageRules.some(row => row.priority === rule.priority)) throw new Error('Target page rules conflict in ' + name);
      pageRules.push(await target.write<Item>('POST', path + '/pagerules', payload));
    }
    for (const ruleset of results[name + '/rulesets'] as Item[]) {
      if (ruleset.kind === 'managed' || managed.has(String(ruleset.id)) || review.skipRulesets.includes(String(ruleset.id))) continue;
      const details = results[name + '/ruleset/' + ruleset.id] as Item;
      const rules = details?.rules as Item[];
      if (ruleset.kind !== 'zone' || !Array.isArray(rules) || rules.some(rule => !portableReferences(rule, managed))) {
        throw new Error('Ruleset dependencies require a target-specific mapping in ' + name);
      }
      const entry = path + '/rulesets/phases/' + segment(String(ruleset.phase)) + '/entrypoint';
      const payload = {rules: rules.map(rule => pick(rule, [
        'action', 'action_parameters', 'description', 'enabled', 'expression', 'ratelimit', 'logging', 'ref',
      ]))};
      const existing = await target.optional<Item>(entry);
      if (existing) {
        const live = (existing.rules ?? []) as Item[];
        if (live.length !== payload.rules.length || payload.rules.some((rule, index) => !identical(rule, live[index]))) {
          throw new Error('Conflicting target ruleset entrypoint in ' + name);
        }
      } else {
        await target.write('PUT', entry, payload);
      }
    }
    const fallback = results[name + '/fallbackOrigin'] as Item | undefined;
    if (fallback?.origin) {
      const endpoint = path + '/custom_hostnames/fallback_origin';
      const hostnames = results[name + '/customHostnames'];
      const unused = Array.isArray(hostnames) && hostnames.length === 0;
      try {
        const existing = await target.optional<Item>(endpoint);
        if (existing?.origin !== fallback.origin) await target.write('PUT', endpoint, {origin: fallback.origin});
      } catch (error) {
        // A target zone without SSL for SaaS refuses the read (HTTP 401, code 1456: runs 46526172080 and 46533162449).
        // Only custom hostnames use a fallback origin, so it is left out when the source zone has none.
        if (!unused || !(error instanceof ApiError) || ![401, 403].includes(error.status)) throw error;
        log(`${name}: SaaS fallback origin not copied (the target zone has no SSL for SaaS, and the source zone has no custom hostnames).`);
      }
    }
    log(`${name}: reviewed DNS records and rules are in place.`);
  }
  return map;
}

/** Execute/skip rules may reference Cloudflare-managed rulesets (catalog IDs are the same in every account), not lists or custom rulesets. */
export function portableReferences(rule: Item, managed: Set<string>) {
  if (!['execute', 'skip', 'redirect'].includes(String(rule.action))) return true;
  const params = (rule.action_parameters ?? {}) as Item;
  const text = JSON.stringify(params);
  if (/"list_id"\s*:/.test(text) || (rule.action === 'redirect' && /"(id|ruleset|rulesets)"\s*:/.test(text))) return false;
  const ids: string[] = [];
  if (typeof params.id === 'string') ids.push(params.id);
  if (typeof params.ruleset === 'string') ids.push(params.ruleset);
  if (Array.isArray(params.rulesets)) ids.push(...params.rulesets.map(String));
  if (params.rules && typeof params.rules === 'object') ids.push(...Object.keys(params.rules as Item));
  return ids.every(id => id === 'current' || managed.has(id));
}

export async function activateSaas(target: Cloudflare, snapshot: Dashboard, zoneMap: ZoneMap, delay = sleep, maxAttempts = 20) {
  for (const {name, id} of Object.values(zoneMap)) {
    if (!zones.includes(name)) throw new Error('Unexpected SaaS zone');
    const zone = await target.get<Item>('/zones/' + segment(id));
    if (zone.name !== name || zone.status !== 'active' || (zone.account as Item | undefined)?.id !== target.id) {
      throw new Error('SaaS target zone is not active: ' + name);
    }
    const path = '/zones/' + segment(id) + '/custom_hostnames';
    const wanted = snapshot.results[name + '/customHostnames'] as Item[];
    // A zone without SSL for SaaS refuses even the listing (HTTP 403, code 1404: run 47531747339), so a zone whose
    // source had no custom hostname is not asked.
    if (wanted.length === 0) continue;
    const existing = await target.list<Item>(path, {per_page: 50});
    const origin = await target.get<Item>(path + '/fallback_origin');
    if (origin.status !== 'active') throw new Error('SaaS fallback origin is still pending in ' + name);
    for (const host of wanted) {
      const ssl = host.ssl as Item | undefined;
      if (ssl?.custom_certificate || ssl?.custom_key || ssl?.custom_cert_bundle) {
        throw new Error('Custom SaaS certificate must be reissued before migration proceeds');
      }
      await ensureNamed(existing, 'hostname', requireId(host, 'hostname'), () =>
        target.write('POST', path, {
          ...pick(host, ['hostname', 'custom_origin_server', 'custom_origin_sni', 'custom_metadata']),
          ssl: pick(ssl ?? {}, ['method', 'type', 'settings', 'wildcard', 'bundle_method']),
        }));
    }
    let active = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const deployed = await target.list<Item>(path, {per_page: 50});
      active = wanted.every(host => deployed.some(row => row.hostname === host.hostname &&
        row.status === 'active' && (row.ssl as Item | undefined)?.status === 'active'));
      if (active) break;
      if (attempt + 1 < maxAttempts) await delay(15_000);
    }
    if (!active) throw new Error('SaaS hostnames or TLS are still pending in ' + name);
  }
}
