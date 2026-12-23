/**
 * Cloudflare billing model (COST-GAPS): list prices and the account's monthly included usage per
 * billed meter, and how Cloudflare turns usage into an invoice line.
 *
 * Checked against the owner's Cloudflare invoice for 2026-10-23 → 2026-11-21 ($262.51): every line
 * is ceil((usage − included) / unit) × price, so a meter is billed in whole units (a million
 * requests, a GB-month) once it is past its allowance. KV writes at 621.13K billable were $5.00
 * (one whole million), R2 Class A at 5.62M billable was $27.00 (six millions). The allowances
 * apply once per account and month, while the collector prices each resource-day at list price
 * (ops_daily.cost_usd), so admin-api applies them here to the month's totals.
 *
 * The account is shared with other projects: these meters only ever see al-ummah usage, so the
 * billed estimate is Al Ummah Now's share at billed rates, not the whole invoice.
 */

export interface CfMeter {
  /** Included per month on Workers Paid (in the meter's own unit: requests, ms, GB-months…); per UTC day when `perDay`. */
  included: number;
  /** The allowance resets every UTC day (Workers AI: 10,000 Neurons a day), so a month's billable usage is the sum of each day's excess. */
  perDay?: boolean;
  /** Billing step: the price is per this many units, and billable usage is rounded up to whole steps. */
  unit: number;
  /** USD per `unit`. */
  price: number;
  /** false: listed by Cloudflare but not billed today (Analytics Engine). */
  billed?: boolean;
  /** What the collector measures it from; 'none' = no al-ummah usage source (shown, never estimated). */
  source: 'measured' | 'estimated' | 'none';
}

/** Workers Paid, 2026-11. */
export const CF_METERS = {
  workers_requests: { included: 10e6, unit: 1e6, price: 0.3, source: 'measured' },
  workers_cpu_ms: { included: 30e6, unit: 1e6, price: 0.02, source: 'measured' },
  /** Workers Logs events: one per logged invocation plus one per console line (estimated, see LOG_EVENTS_PER_REQUEST). */
  logs_events: { included: 20e6, unit: 1e6, price: 0.6, source: 'estimated' },
  /** Requests of Workers with logpush: true (Workers Trace Events Logpush). */
  logpush_requests: { included: 10e6, unit: 1e6, price: 0.05, source: 'measured' },
  d1_rows_read: { included: 25e9, unit: 1e6, price: 0.001, source: 'measured' },
  d1_rows_written: { included: 50e6, unit: 1e6, price: 1, source: 'measured' },
  d1_storage_gb: { included: 5, unit: 1, price: 0.75, source: 'measured' },
  r2_class_a: { included: 1e6, unit: 1e6, price: 4.5, source: 'measured' },
  r2_class_b: { included: 10e6, unit: 1e6, price: 0.36, source: 'measured' },
  r2_storage_gb: { included: 10, unit: 1, price: 0.015, source: 'measured' },
  kv_reads: { included: 10e6, unit: 1e6, price: 0.5, source: 'measured' },
  kv_writes: { included: 1e6, unit: 1e6, price: 5, source: 'measured' },
  kv_deletes: { included: 1e6, unit: 1e6, price: 5, source: 'measured' },
  kv_lists: { included: 1e6, unit: 1e6, price: 5, source: 'measured' },
  kv_storage_gb: { included: 1, unit: 1, price: 0.5, source: 'measured' },
  queues_operations: { included: 1e6, unit: 1e6, price: 0.4, source: 'measured' },
  do_requests: { included: 1e6, unit: 1e6, price: 0.15, source: 'measured' },
  do_gb_seconds: { included: 400e3, unit: 1e6, price: 12.5, source: 'measured' },
  do_storage_reads: { included: 1e6, unit: 1e6, price: 0.2, source: 'measured' },
  do_storage_writes: { included: 1e6, unit: 1e6, price: 1, source: 'measured' },
  /** Durable Objects on the key-value backend: delete requests, billed like writes. */
  do_storage_deletes: { included: 1e6, unit: 1e6, price: 1, source: 'measured' },
  /** Durable Objects on the SQLite backend: rows read and written. */
  do_rows_read: { included: 25e9, unit: 1e6, price: 0.001, source: 'measured' },
  do_rows_written: { included: 50e6, unit: 1e6, price: 1, source: 'measured' },
  /** Durable Objects stored data, key-value backend (GB-months). */
  do_storage_gb: { included: 1, unit: 1, price: 0.2, source: 'measured' },
  /** Durable Objects SQL stored data, SQLite backend (GB-months). */
  do_sql_storage_gb: { included: 5, unit: 1, price: 0.2, source: 'measured' },
  /**
   * Containers (the media transcoder): CPU as used, memory and disk while an instance runs, per
   * second (Cloudflare bills them by the second, not in millions: the 2026-11 invoice charged
   * 1.655M billable vCPU-seconds as $33.10). Included: 375 vCPU-minutes, 25 GiB-hours, 200 GB-hours.
   */
  containers_vcpu_s: { included: 375 * 60, unit: 1, price: 0.00002, source: 'measured' },
  containers_memory_gib_s: { included: 25 * 3600, unit: 1, price: 0.0000025, source: 'measured' },
  containers_disk_gb_s: { included: 200 * 3600, unit: 1, price: 0.00000007, source: 'measured' },
  /** Containers network egress (bytes a container sends), per region group, in GB. */
  containers_egress_na_eu_gb: { included: 1000, unit: 1, price: 0.025, source: 'measured' },
  containers_egress_oc_kr_tw_gb: { included: 500, unit: 1, price: 0.05, source: 'measured' },
  containers_egress_other_gb: { included: 500, unit: 1, price: 0.04, source: 'measured' },
  /** Workers AI ("Regular Twitch Neurons"): 10,000 Neurons a day free, then $0.011 per 1,000 (captions, titles, moderation, review). */
  workers_ai_neurons: { included: 10_000, perDay: true, unit: 1000, price: 0.011, source: 'measured' },
  /** Browser Run: no al-ummah Worker binds it (the invoice's hours belong to another project on the account). */
  browser_hours: { included: 10, unit: 1, price: 0.09, source: 'none' },
  /** Workers Analytics Engine (RUM, abuse and auth event datasets): "you will not be billed" today. */
  analytics_engine_writes: { included: 10e6, unit: 1e6, price: 0.25, billed: false, source: 'none' },
  /** Images binding transformations (apps/web), billable events of our Workers; the first 5,000 a month are free. */
  images_transformations: { included: 5000, unit: 1000, price: 0.5, source: 'measured' },
  /** Artifacts (Git repositories for agents): no al-ummah Worker uses it; billed from 2026-11-19. */
  artifacts_operations: { included: 10_000, unit: 1000, price: 0.15, source: 'none' },
} as const satisfies Record<string, CfMeter>;

export type CfMeterKey = keyof typeof CF_METERS;
export const CF_METER_KEYS = Object.keys(CF_METERS) as CfMeterKey[];

/**
 * Workers Logs events per logged request: an invocation log plus the console lines it writes.
 * Calibrated on the 2026-10-23 → 11-21 invoice (102.75M events for 60.73M Workers requests).
 */
export const LOG_EVENTS_PER_REQUEST = 1.7;

export interface CfBillLine {
  key: CfMeterKey;
  used: number;
  included: number;
  /** Usage past the allowance, before rounding up to whole units. */
  billable: number;
  /** What Cloudflare charges for it (0 for a meter it does not bill). */
  cost: number;
  /** used / unit × price: the same usage at list price, no allowance, no rounding. */
  listCost: number;
}

export interface CfBill {
  lines: CfBillLine[];
  /** Billed estimate after the included usage, in USD. */
  total: number;
  /** The same usage at list price. */
  listTotal: number;
}

/**
 * To the cent, half up. The nudge keeps a product that lands on a half cent in binary (27 GB-months
 * × $0.015 = 0.40499999…) at Cloudflare's $0.41, not $0.40.
 */
const cents = (v: number) => Math.round(v * 100 + 1e-7) / 100;

export interface BillOptions {
  /** Days in the billed month (a per-day allowance is shown as the month's total). Default 30. */
  daysInMonth?: number;
  /** Per-day usage of perDay meters: the billable part is each day's usage past that day's allowance. */
  daily?: Partial<Record<CfMeterKey, number[]>>;
  /**
   * The meters with their prices as they stand on the billed day (cost-rates.ts effectiveCfMeters:
   * the admin-managed rates). Default CF_METERS, the built-in list prices.
   */
  meters?: Record<CfMeterKey, CfMeter>;
}

/** The month's allowance of a meter (a per-day allowance times the month's days). */
export function includedInMonth(key: CfMeterKey, daysInMonth = 30, meters?: Record<CfMeterKey, CfMeter>): number {
  const m: CfMeter = meters?.[key] ?? CF_METERS[key];
  return m.perDay ? m.included * daysInMonth : m.included;
}

/** One meter's invoice line for a month of usage. */
export function billLine(key: CfMeterKey, used: number, opts: BillOptions = {}): CfBillLine {
  const m: CfMeter = opts.meters?.[key] ?? CF_METERS[key];
  const u = Number.isFinite(used) && used > 0 ? used : 0;
  const included = includedInMonth(key, opts.daysInMonth, opts.meters);
  const days = m.perDay ? opts.daily?.[key] : undefined;
  const billable = days ? days.reduce((sum, d) => sum + Math.max(0, (Number.isFinite(d) ? d : 0) - m.included), 0) : Math.max(0, u - included);
  // Whole units, with a hair of slack so 60.000000001M (float noise) is not billed as 61
  const units = billable > 0 ? Math.ceil(billable / m.unit - 1e-9) : 0;
  const active = m.billed !== false;
  return { key, used: u, included, billable, cost: active ? cents(units * m.price) : 0, listCost: active ? Math.round((u / m.unit) * m.price * 1e6) / 1e6 : 0 };
}

/** The month's Cloudflare bill for this usage: every meter past its allowance, in whole units. */
export function billMonth(usage: Partial<Record<CfMeterKey, number>>, opts: BillOptions = {}): CfBill {
  const lines = CF_METER_KEYS.map((k) => billLine(k, usage[k] ?? 0, opts));
  return { lines, total: cents(lines.reduce((s, l) => s + l.cost, 0)), listTotal: cents(lines.reduce((s, l) => s + l.listCost, 0)) };
}

/** Which Cloudflare invoice lines make up each product on the Costs page. */
export const CF_PRODUCT_METERS = {
  workers: ['workers_requests', 'workers_cpu_ms', 'logs_events', 'logpush_requests', 'images_transformations'],
  d1: ['d1_rows_read', 'd1_rows_written', 'd1_storage_gb'],
  r2: ['r2_class_a', 'r2_class_b', 'r2_storage_gb'],
  kv: ['kv_reads', 'kv_writes', 'kv_lists', 'kv_deletes', 'kv_storage_gb'],
  durable_objects: ['do_requests', 'do_gb_seconds', 'do_storage_reads', 'do_storage_writes', 'do_storage_deletes', 'do_rows_read', 'do_rows_written', 'do_storage_gb', 'do_sql_storage_gb'],
  queues: ['queues_operations'],
  containers: ['containers_vcpu_s', 'containers_memory_gib_s', 'containers_disk_gb_s', 'containers_egress_na_eu_gb', 'containers_egress_oc_kr_tw_gb', 'containers_egress_other_gb'],
  workers_ai: ['workers_ai_neurons'],
} as const satisfies Record<string, readonly CfMeterKey[]>;

export const CONTAINER_METERS = CF_PRODUCT_METERS.containers;

/** Containers egress is priced by where the container ran (Cloudflare's three region groups). */
export type ContainerEgressGroup = 'na_eu' | 'oc_kr_tw' | 'other';
export const CONTAINER_EGRESS_METER: Record<ContainerEgressGroup, CfMeterKey> = {
  na_eu: 'containers_egress_na_eu_gb',
  oc_kr_tw: 'containers_egress_oc_kr_tw_gb',
  other: 'containers_egress_other_gb',
};

/** Cloudflare data centres in South Korea and Taiwan (priced with Oceania); the region code alone says "apac". */
const KR_TW_LOCATIONS = new Set(['ICN', 'GMP', 'PUS', 'TPE', 'KHH', 'RMQ']);

/**
 * The egress price group of a container placement, from containersUsageAdaptiveGroups `region`
 * (Cloudflare's location hints: wnam, enam, weur, eeur, sam, apac, oc, afr, me) and `location`
 * (the data centre). An unknown or empty region counts as North America and Europe, where every
 * al-ummah container has run so far.
 */
export function containerEgressGroup(region: string | null | undefined, location?: string | null): ContainerEgressGroup {
  const r = String(region ?? '').trim().toLowerCase();
  const loc = String(location ?? '').trim().toUpperCase().slice(0, 3);
  if (r === 'oc' || KR_TW_LOCATIONS.has(loc)) return 'oc_kr_tw';
  if (!r || ['wnam', 'enam', 'weur', 'eeur', 'na', 'eu', 'nam', 'eur'].includes(r)) return 'na_eu';
  return 'other';
}

/**
 * The model's meter for a line of Cloudflare's account billable usage (GET
 * /accounts/{id}/billable/usage, `x_BillableMetricName`), by the names the invoice prints
 * ("Container vCPU", "DO Rows Read", "Regular Twitch Neurons"…). null for a line the model does not
 * know; the Costs page lists those apart rather than dropping them.
 */
export function cfMeterOfBillingName(name: string | null | undefined): CfMeterKey | null {
  const n = String(name ?? '')
    .toLowerCase()
    .replace(/durable objects?/g, 'do')
    .replace(/[^a-z0-9+ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!n || /workers? (for )?platforms?/.test(n)) return null;
  const rules: [RegExp, CfMeterKey][] = [
    [/container.*egress.*(north america|europe)/, 'containers_egress_na_eu_gb'],
    [/container.*egress.*(oceania|korea|taiwan)/, 'containers_egress_oc_kr_tw_gb'],
    [/container.*egress/, 'containers_egress_other_gb'],
    [/container.*(vcpu|cpu)/, 'containers_vcpu_s'],
    [/container.*memory/, 'containers_memory_gib_s'],
    [/container.*disk/, 'containers_disk_gb_s'],
    [/neuron/, 'workers_ai_neurons'],
    [/images?.*transform/, 'images_transformations'],
    [/artifacts?.*op/, 'artifacts_operations'],
    [/browser/, 'browser_hours'],
    [/analytics engine/, 'analytics_engine_writes'],
    [/^do .*sql storage/, 'do_sql_storage_gb'],
    [/^do .*storage deletes?/, 'do_storage_deletes'],
    [/^do .*storage writes?/, 'do_storage_writes'],
    [/^do .*storage reads?/, 'do_storage_reads'],
    [/^do .*rows read/, 'do_rows_read'],
    [/^do .*rows written/, 'do_rows_written'],
    [/^do .*(compute )?duration/, 'do_gb_seconds'],
    [/^do .*requests?/, 'do_requests'],
    [/^do .*storage/, 'do_storage_gb'],
    [/^kv .*reads?/, 'kv_reads'],
    [/^kv .*writes?/, 'kv_writes'],
    [/^kv .*deletes?/, 'kv_deletes'],
    [/^kv .*lists?/, 'kv_lists'],
    [/^kv .*storage/, 'kv_storage_gb'],
    [/^d1 .*rows read/, 'd1_rows_read'],
    [/^d1 .*rows written/, 'd1_rows_written'],
    [/^d1 .*storage/, 'd1_storage_gb'],
    [/^r2 .*class a/, 'r2_class_a'],
    [/^r2 .*class b/, 'r2_class_b'],
    [/^r2 .*storage/, 'r2_storage_gb'],
    [/queue/, 'queues_operations'],
    [/logpush/, 'logpush_requests'],
    [/(observability )?logs?( events)?$|workers logs/, 'logs_events'],
    [/workers? .*cpu/, 'workers_cpu_ms'],
    [/workers? .*requests?/, 'workers_requests'],
  ];
  for (const [re, key] of rules) if (re.test(n)) return key;
  return null;
}

/**
 * A billable-usage quantity in the meter's own unit. Cloudflare states the unit per line
 * (`ConsumedUnit`); seconds-based container meters may come in minutes or hours, storage in bytes.
 */
export function toMeterUnit(key: CfMeterKey, quantity: number, unit: string | null | undefined): number {
  const q = Number.isFinite(quantity) ? quantity : 0;
  const u = String(unit ?? '').toLowerCase();
  if (key.startsWith('containers_') && !key.includes('egress')) {
    if (/hour/.test(u)) return q * 3600;
    if (/min/.test(u)) return q * 60;
    return q;
  }
  if (key.endsWith('_gb') || key.endsWith('_storage_gb')) {
    if (/^(b|bytes?)(-|$| )/.test(u)) return q / (key.includes('egress') ? 1e9 : 1024 ** 3);
    if (/^tb/.test(u)) return q * 1000;
  }
  return q;
}

/** Cloudflare's metered usage for the current Workers billing period. */
export interface CfAccountBill {
  analyticsCycleDay?: number;
  start: string;
  end: string;
  through: string;
  currency: string | null;
  lines: {
    id: string;
    name: string;
    meter: CfMeterKey | null;
    used: number;
    unit: string | null;
    billable: number | null;
    pricingUnit: string | null;
    cost: number | null;
  }[];
}

/**
 * Days of a period that must have passed before its own pace is carried to the end of it. Minutes
 * into a period, a few thousand CPU ms scale up to a bill (2026-12-23: 10 minutes × 4,200). A week
 * covers the busy and the quiet days, and hides nothing: a meter that runs out in the first week is
 * 80% used within it, which alerts on the real use.
 */
export const PROJECTION_MIN_DAYS = 7;

/** How many times over the whole period is what has passed of it; null while too little has passed to project. */
export function paceScale(elapsedDays: number, periodDays: number): number | null {
  return elapsedDays >= PROJECTION_MIN_DAYS ? Math.max(1, periodDays / elapsedDays) : null;
}

/** Monthly UTC billing dates, clamping the configured day to the end of short months. */
export function cloudflareBillingPeriod(now: Date, day: number): { start: string; end: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const anchor = (offset: number) => new Date(Date.UTC(year, month + offset, Math.min(day, new Date(Date.UTC(year, month + offset + 1, 0)).getUTCDate())));
  const offset = +now < +anchor(0) ? -1 : 0;
  return { start: anchor(offset).toISOString(), end: anchor(offset + 1).toISOString() };
}
