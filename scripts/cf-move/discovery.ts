import { ApiError, Cloudflare, segment } from './cloudflare.ts';
import { type Inventory } from './inventory.ts';

export type Item = Record<string, unknown>;
type Read = { label: string; path: string; list?: true; query?: Record<string, string | number>; optional?: true };
const pages = { per_page: 50 };
export function belongs(host: string, names: string[]) {
  return names.some(name => host === name || host.endsWith('.' + name));
}

export function zoneReads(id: string): Read[] {
  const zone = '/zones/' + segment(id);
  return [
    {label: 'dns', path: zone + '/dns_records', list: true},
    {label: 'rulesets', path: zone + '/rulesets', list: true},
    {label: 'pageRules', path: zone + '/pagerules', list: true},
    {label: 'customHostnames', path: zone + '/custom_hostnames', list: true},
    {label: 'fallbackOrigin', path: zone + '/custom_hostnames/fallback_origin', optional: true},
    {label: 'emailRouting', path: zone + '/email/routing', optional: true},
    {label: 'emailRules', path: zone + '/email/routing/rules', list: true},
    {label: 'emailCatchAll', path: zone + '/email/routing/rules/catch_all', optional: true},
    {label: 'workersRoutes', path: zone + '/workers/routes', list: true},
    {label: 'settings', path: zone + '/settings', list: true},
  ];
}

export function scopedReads(account: string, i: Inventory): Read[] {
  const reads: Read[] = [
    {label: 'turnstile', path: account + '/challenges/widgets', list: true},
    {label: 'access', path: account + '/access/apps', list: true},
    {label: 'workerDomains', path: account + '/workers/domains', list: true},
  ];
  for (const r of i.resources) {
    const name = segment(r.name);
    const id = segment(r.id ?? '');
    if (r.kind === 'worker') {
      reads.push({label: 'workerSecrets/' + r.name, path: account + '/workers/scripts/' + name + '/secrets', list: true});
      reads.push({label: 'schedules/' + r.name, path: account + '/workers/scripts/' + name + '/schedules', optional: true});
    }
    if (r.kind === 'd1') reads.push({label: 'd1/' + r.name, path: account + '/d1/database/' + id});
    if (r.kind === 'store') reads.push({label: 'store/' + r.name, path: account + '/secrets_store/stores/' + id + '/secrets', list: true});
  }
  return reads;
}

export function discoveryReader(base: Cloudflare, supplementary: Cloudflare | undefined, label: string) {
  if (supplementary && base.id !== supplementary.id) throw new Error('Inventory tokens must address the same account');
  return supplementary && /(?:^access$|\/(?:emailRouting|emailRules|emailCatchAll|pageRules|rulesets)$|\/ruleset\/)/.test(label)
    ? supplementary : base;
}

export async function discover(source: Cloudflare, i: Inventory, supplementary?: Cloudflare) {
  const results: Record<string, unknown> = {};
  const issues: { label: string; error: string }[] = [];
  async function capture<T>(label: string, fn: () => Promise<T>) {
    try {
      const result = await fn();
      results[label] = result ?? null;
      return result;
    } catch (error) {
      issues.push({ label, error: error instanceof ApiError ? error.message : 'Cloudflare request or response failed' });
      return undefined;
    }
  }
  function run(read: Read, prefix = '') {
    const label = prefix + read.label;
    const client = discoveryReader(source, supplementary, label);
    return capture<Item[] | Item | undefined>(label, () => read.list
      ? client.list<Item>(read.path, read.query ?? pages)
      : read.optional ? client.optional<Item>(read.path) : client.get<Item>(read.path));
  }
  const zoneRows = await capture('zones', async () => (
    await source.list<Item>('/zones', { ...pages, 'account.id': source.id })
  ).filter(row => i.zones.includes(String(row.name))));
  for (const zoneName of i.zones) {
    const zone = zoneRows?.find(z => z.name === zoneName);
    if (!zone) {
      issues.push({label: zoneName, error: 'Zone missing from source account listing'});
      continue;
    }
    for (const read of zoneReads(String(zone.id))) {
      const result = await run(read, zoneName + '/');
      if (read.label === 'rulesets' && Array.isArray(result)) {
        for (const ruleset of result) {
          // Managed rulesets have catalog IDs that repeat across zones. Zone
          // deployments and overrides are in the zone's own entrypoint.
          if (ruleset.kind === 'managed') continue;
          const label = zoneName + '/ruleset/' + ruleset.id;
          await capture(label, () => discoveryReader(source, supplementary, label).get(read.path + '/' + segment(String(ruleset.id))));
        }
      }
    }
  }
  for (const read of scopedReads(source.account, i)) {
    if (read.label === 'access' || read.label === 'turnstile' || read.label === 'workerDomains') {
      await capture(read.label, async () => {
        const rows = await discoveryReader(source, supplementary, read.label).list<Item>(read.path, pages);
        if (read.label === 'workerDomains') return rows.filter(row =>
          i.workers.some(w => w.name === row.service) || belongs(String(row.hostname), i.zones));
        return rows.filter(row => {
          const domains = [row.domain, ...(Array.isArray(row.domains) ? row.domains : []),
            ...(Array.isArray(row.destinations) ? row.destinations.map(d => d.uri) : [])];
          return domains.some(domain => typeof domain === 'string' &&
            belongs(domain.replace(/^https?:\/\//, '').split('/')[0], i.zones));
        }).map(({secret: _secret, ...row}) => row);
      });
    } else {
      await run(read);
    }
  }
  await capture('unmatchedWorkers', async () => (
    await source.list<Item>(source.account + '/workers/scripts', pages)
  ).flatMap(row => {
    const name = String(row.id);
    if (!/^(?:al-ummah-|videos(?:-|$))/.test(name) || i.workers.some(w => w.name === name)) return [];
    if (i.env === 'prod' ? /-(?:qa|stage|dev|staging|preview|local|pr-\d+)$/.test(name) : !name.endsWith('-' + i.env)) return [];
    return [name];
  }));
  const queues = await capture('queues', async () => (
    await source.list<Item>(source.account + '/queues', pages)
  ).filter(row => i.resources.some(r => r.kind === 'queue' && r.name === row.queue_name)));
  for (const r of i.resources.filter(r => r.kind === 'queue')) {
    const queue = queues?.find(q => q.queue_name === r.name);
    if (!queue) {
      issues.push({label: 'queue/' + r.name, error: 'Queue missing from source account listing'});
      continue;
    }
    await run({label: 'queueConsumers/' + r.name, path: source.account + '/queues/' + segment(String(queue.queue_id)) + '/consumers', list: true});
  }
  const r2 = i.resources.filter(r => r.kind === 'r2');
  for (const r of r2) {
    const name = segment(r.name);
    const bucket = source.account + '/r2/buckets/' + name;
    const headers = r.jurisdiction ? {'cf-r2-jurisdiction': r.jurisdiction} : undefined;
    for (const setting of ['cors', 'lifecycle', 'lock', 'domains/custom', 'domains/managed']) {
      await capture('r2/' + r.name + '/' + setting, () => source.optional(bucket + '/' + setting, headers));
    }
    await capture('r2/' + r.name + '/notifications', () =>
      source.optional(source.account + '/event_notifications/r2/' + name + '/configuration', headers));
  }
  // Key counts (never names) for the namespaces the final pass copies, to size the copy.
  for (const r of i.resources.filter(r => r.kind === 'kv' && r.policy === 'copy' && r.id)) {
    await capture('kvCount/' + r.name, async () => (await source.list<Item>(
      source.account + '/storage/kv/namespaces/' + segment(r.id!) + '/keys', {limit: 1000}, undefined, true)).length);
  }
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 2);
  const since = date.toISOString();
  await capture('r2Storage', async () => {
    const result = await source.call<{viewer: {accounts: {r2StorageAdaptiveGroups: unknown[]}[]}}>('POST', '/graphql', {
      query: 'query R2($account: string, $buckets: [string!], $since: Time) { viewer { accounts(filter: {accountTag: $account}) { r2StorageAdaptiveGroups(limit: 1000, filter: {bucketName_in: $buckets, datetime_geq: $since}) { dimensions { bucketName date } max { objectCount payloadSize metadataSize } } } } }',
      variables: { account: source.id, buckets: r2.map(r => r.name), since },
    });
    return result.result.viewer.accounts[0]?.r2StorageAdaptiveGroups ?? [];
  });
  return {sourceAccount: source.id, collectedAt: new Date().toISOString(), results, issues};
}
export type Dashboard = Awaited<ReturnType<typeof discover>>;

const fields = (item: Item, keys: string[]) => Object.fromEntries(keys.filter(key => key in item).map(key => [key, item[key]]));

export function dashboardSummary(i: Inventory, dashboard: Dashboard) {
  const {results, issues, collectedAt} = dashboard;
  const list = (label: string) => Array.isArray(results[label]) ? results[label] as Item[] : [];
  const read = (label: string) => (results[label] ?? {}) as Item;
  const count = (label: string) => Array.isArray(results[label]) ? (results[label] as unknown[]).length : null;
  const app = 'alummahnow.app/';
  const metrics = list('r2Storage').map(row => ({
    bucket: String((row.dimensions as Item | undefined)?.bucketName ?? ''),
    measured: String((row.dimensions as Item | undefined)?.date ?? ''),
    objects: (row.max as Item | undefined)?.objectCount,
    payloadBytes: (row.max as Item | undefined)?.payloadSize,
    metadataBytes: (row.max as Item | undefined)?.metadataSize,
  }));
  const r2Storage = i.resources.filter(r => r.kind === 'r2').map(r => {
    const sample = metrics.filter(row => row.bucket === r.name).sort((a, b) => b.measured.localeCompare(a.measured))[0];
    return sample ?? {bucket: r.name, measured: null, objects: null, payloadBytes: null, metadataBytes: null};
  });
  const measuredStorageBytes = r2Storage.reduce((total, row) => total +
    (typeof row.payloadBytes === 'number' ? row.payloadBytes : 0) +
    (typeof row.metadataBytes === 'number' ? row.metadataBytes : 0), 0);
  const knownBuckets = r2Storage.filter(row => row.measured !== null && typeof row.payloadBytes === 'number' &&
    typeof row.metadataBytes === 'number' && typeof row.objects === 'number').length;
  return {
    collectedAt, issues: issues.map(({label}) => ({label})),
    zones: i.zones.map(name => ({
      name,
      dns: count(name + '/dns'),
      rulesets: count(name + '/rulesets'),
      pageRules: count(name + '/pageRules'),
      customHostnames: count(name + '/customHostnames'),
      workersRoutes: count(name + '/workersRoutes'),
      emailRules: count(name + '/emailRules'),
      emailRoutingEnabled: read(name + '/emailRouting').enabled ?? null,
      fallbackOriginConfigured: Boolean(read(name + '/fallbackOrigin').origin),
    })),
    appZoneSignals: {
      dnsTypes: list(app + 'dns').map(row => row.type),
      customDomains: list('workerDomains').filter(row => belongs(String(row.hostname), ['alummahnow.app']))
        .map(row => fields(row, ['hostname', 'service'])),
      redirectRuleCount: list(app + 'rulesets').filter(row => String(row.phase).includes('redirect')).length,
      workerRoutes: list(app + 'workersRoutes').map(row => fields(row, ['pattern', 'script'])),
      pageRuleActions: list(app + 'pageRules').map(row => Array.isArray(row.actions) ? row.actions.map((action: Item) => action.id) : []),
      rulePhases: list(app + 'rulesets').map(row => row.phase),
    },
    unmatchedWorkers: results.unmatchedWorkers ?? [],
    managedR2Domains: i.resources.flatMap(resource => {
      if (resource.kind !== 'r2') return [];
      const domain = read('r2/' + resource.name + '/domains/managed');
      return domain.enabled && typeof domain.domain === 'string' && /^[a-z0-9.-]+\.r2\.dev$/i.test(domain.domain)
        ? [{bucket: resource.name, hostname: domain.domain}] : [];
    }),
    account: Object.fromEntries(['turnstile', 'access', 'workerDomains', 'queues'].map(key => [key, count(key)])),
    kvKeyCounts: Object.fromEntries(i.resources.filter(r => r.kind === 'kv' && r.policy === 'copy').map(r => [r.name, results['kvCount/' + r.name] ?? null])),
    storage: i.resources.flatMap(r => r.kind === 'd1'
      ? [{name: r.name, bytes: read('d1/' + r.name).file_size ?? null}]
      : []),
    r2Storage,
    estimatedOverlap: {
      measuredStorageBytes, knownBuckets, totalBuckets: r2Storage.length,
      storagePerAccountUsd: measuredStorageBytes / 1_000_000_000 * 0.015,
      bothAccountsStorageUsd: measuredStorageBytes / 1_000_000_000 * 0.015 * 2,
      // Apply the second Workers subscription once after aggregating the three inventories.
      secondWorkersPaidUsd: 5,
      assumptions: 'One month, R2 Standard rates, excludes free allowance and request charges',
    },
    dashboardOnly: {
      turnstile: list('turnstile').map(row => fields(row, ['name', 'mode', 'domains'])),
      access: list('access').map(row => fields(row, ['name', 'type'])),
      zones: i.zones.map(name => ({
        name,
        dnsTypes: list(name + '/dns').reduce<Record<string, number>>((counts, row) => {
          const type = String(row.type);
          counts[type] = (counts[type] ?? 0) + 1;
          return counts;
        }, {}),
        rulesetPhases: list(name + '/rulesets').map(row => fields(row, ['kind', 'phase'])),
        pageRuleActions: list(name + '/pageRules').flatMap(row =>
          Array.isArray(row.actions) ? row.actions.map((action: Item) => action.id) : []),
        customHostnameStatuses: list(name + '/customHostnames').map(row => fields(row, ['status'])),
        emailRules: list(name + '/emailRules').map(row => fields(row, ['enabled', 'priority'])),
      })),
    },
    workerSecrets: Object.fromEntries(i.workers.map(w => [w.name, count('workerSecrets/' + w.name) === null ? null : list('workerSecrets/' + w.name).map(row => row.name)])),
    storeSecretCounts: Object.fromEntries(i.resources.filter(r => r.kind === 'store').map(r => [r.name, list('store/' + r.name).length])),
    queueConsumers: Object.fromEntries(i.resources.filter(r => r.kind === 'queue').map(r => [r.name, count('queueConsumers/' + r.name)])),
    r2Settings: Object.fromEntries(i.resources.filter(r => r.kind === 'r2').map(r => [
      r.name, Object.fromEntries(['cors', 'lifecycle', 'lock', 'domains/custom', 'domains/managed', 'notifications'].map(key => {
        const setting = read('r2/' + r.name + '/' + key);
        return [key, Array.isArray(setting.rules) ? setting.rules.length :
          Array.isArray(setting.domains) ? setting.domains.length :
          Array.isArray(setting.queues) ? setting.queues.length : setting.enabled ?? null];
      })),
    ])),
  };
}

export function checklist(i: Inventory, dashboard?: ReturnType<typeof dashboardSummary>) {
  const totals = Object.entries(Object.groupBy(i.resources, r => r.kind)).map(([kind, resources]) => `- ${kind} — ${resources!.length}`);
  return [
    `# Cloudflare move inventory — ${i.env}`, '', ...totals, '',
    '- [ ] Review dashboard discovery and resolve missing permissions or resources.',
    '- [ ] Record the purpose and expected behavior of alummahnow.app from its DNS, routes and redirects.',
    '- [ ] Flush the durable comms view and post counters to their backing stores.',
    '- [ ] Preserve evidence bucket retention, audit trail and per-object verification.',
    '- [ ] Rebuild search and derived KV, then verify application behavior.',
    '- [ ] Review the six shared zones and plan their common registrar window.',
    ...(dashboard ? ['', '## Dashboard discovery', '',
      ...dashboard.zones.map(z => `- ${z.name} — ${z.dns ?? 'unknown'} DNS records, ${z.rulesets ?? 'unknown'} rulesets, ${z.pageRules ?? 'unknown'} page rules, ${z.customHostnames ?? 'unknown'} SaaS hostnames`),
      ...dashboard.issues.map(issue => `- [ ] ${issue.label}`)]
      : ['', 'Dashboard discovery requires the read-only GitHub Actions job.']),
    '',
  ].join('\n');
}

// Discovery issue classification. Some reads are expected to fail and are resolved from readable evidence:
// - Email Routing rules and catch-all: resolved when the zone's Email Routing settings say "not enabled" and no MX
//   record points at Cloudflare's route*.mx.cloudflare.net.
// - Cloudflare-managed rulesets: their contents are not readable and their IDs repeat across zones. Overrides live
//   in the zone entrypoints, which are read. Resolved when the listing marks the ruleset non-zone or its ID repeats
//   in more than one zone.
// - Anything else (for example Access apps or Page Rules) is resolved only by a reviewed resolution in dns-review.json.
// Only dns-prepare and the cutover preflight need zero open issues. Other steps refuse only on "blocking" issues,
// which are failures outside these permission-gated reads.

export type Issue = {label: string; error: string};
export type Resolutions = Record<string, string>;
const permissionGated = /(?:^access$|\/(?:emailRouting|emailRules|emailCatchAll|pageRules|rulesets)$|\/ruleset\/)/;

export function managedRulesetIds(dashboard: Dashboard) {
  const seen = new Map<string, Set<string>>();
  const nonZone = new Set<string>();
  for (const [label, value] of Object.entries(dashboard.results)) {
    const match = label.match(/^([^/]+)\/rulesets$/);
    if (!match || !Array.isArray(value)) continue;
    for (const row of value as Item[]) {
      const id = String(row.id);
      if (!seen.has(id)) seen.set(id, new Set());
      seen.get(id)!.add(match[1]);
      if (row.kind !== 'zone') nonZone.add(id);
    }
  }
  return new Set([...seen].filter(([id, zones]) => zones.size > 1 || nonZone.has(id)).map(([id]) => id));
}

export function automaticResolution(dashboard: Dashboard, issue: Issue): string | undefined {
  const email = issue.label.match(/^([^/]+)\/(?:emailRules|emailCatchAll)$/);
  if (email) {
    const zone = email[1];
    const settings = dashboard.results[zone + '/emailRouting'] as Item | null | undefined;
    const dns = dashboard.results[zone + '/dns'];
    const routed = Array.isArray(dns) && (dns as Item[]).some(row => row.type === 'MX' && /(?:^|\.)route\d*\.mx\.cloudflare\.net\.?$/i.test(String(row.content)));
    if (settings && settings.enabled === false && Array.isArray(dns) && !routed) {
      return 'Email Routing not enabled on the zone and no MX record points at Cloudflare Email Routing';
    }
    return undefined;
  }
  const ruleset = issue.label.match(/^[^/]+\/ruleset\/([a-f0-9]{32})$/);
  if (ruleset && managedRulesetIds(dashboard).has(ruleset[1])) {
    return 'Cloudflare-managed ruleset (contents not readable, ID repeats across zones); overrides are read from the zone entrypoints';
  }
  return undefined;
}

export function classifyIssues(dashboard: Dashboard, resolutions: Resolutions = {}) {
  const resolved: (Issue & {reason: string})[] = [];
  const open: Issue[] = [];
  for (const issue of dashboard.issues) {
    const reason = automaticResolution(dashboard, issue) ?? resolutions[issue.label];
    if (reason) resolved.push({...issue, reason});
    else open.push(issue);
  }
  return {resolved, open, blocking: open.filter(issue => !permissionGated.test(issue.label))};
}
