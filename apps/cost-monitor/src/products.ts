/**
 * Per-product daily usage beyond ops_daily (COST-1), written to cost_product_daily:
 *
 *   containers  Cloudflare GraphQL containersUsageAdaptiveGroups for our applications (the dataset
 *               Cloudflare bills: memory and disk while an instance runs, CPU as used, egress per
 *               region group), per application (container_usage_daily) and per env
 *   account     the whole account's billable usage (GET /billable/usage, Billing Read) per metric
 *               and day (cf_account_usage_daily): what the invoice counts, other projects included
 *   bunny       Bunny account billing (GET /billing ThisMonthCharges): the day's row is the month so
 *               far minus the month's earlier rows, so a month's rows always add up to Bunny's figure
 *   resend      emails sent per day (GET /emails, full-access key), priced from the plan in settings
 *
 * Every function takes fetchImpl so the tests run on recorded fixtures. Keys stay in memory; only
 * counts and HTTP statuses are logged or stored.
 */
import { cloudflareBillingPeriod, resolveCostRates, type CostRateKey, type CostRatesSetting, cfMeterOfBillingName, containerEgressGroup, RESEND_PLANS, toMeterUnit, type CfAccountBill, type CfMeterKey, type ContainerEgressGroup, type CostEnv, type ResendPlan } from '@al-ummah/shared-types';
import { CF_API } from './discover';
import { GRAPHQL_URL } from './graphql';
import { envOfName, isAlUmmahName } from './manifest';

/** Containers prices of a rate map (the admin-managed rates of the day; cost-rates.ts), USD per unit. */
export function containerPricesOf(r: Record<CostRateKey, number>) {
  return {
    gibSecond: r.containers_memory_gib_s,
    vcpuSecond: r.containers_vcpu_s,
    gbSecond: r.containers_disk_gb_s,
    egressGb: { na_eu: r.containers_egress_na_eu_gb, oc_kr_tw: r.containers_egress_oc_kr_tw_gb, other: r.containers_egress_other_gb },
  };
}
export type ContainerPrices = ReturnType<typeof containerPricesOf>;

/** The built-in Containers list prices of today (before any admin change). */
export const CONTAINER_PRICES: ContainerPrices = containerPricesOf(resolveCostRates(new Date().toISOString()));

export interface ProductRow {
  day: string;
  env: CostEnv;
  product: 'containers' | 'bunny' | 'resend';
  quantity: number;
  unit: string;
  cost: number;
  source: string;
}

export class ProductFetchError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    /** HTTP status of the refused call, when there was one */
    readonly status?: number,
    /** Refused without a 401/403 (GraphQL "not authorized", or an account the token cannot see) */
    readonly refusal = false,
  ) {
    super(message);
  }
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const dayEnd = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().replace('.000Z', 'Z');

/** GraphQL errors that mean "this token may not read that account", not a passing failure (fetchAiUsage too). */
export const GQL_REFUSED = /not authori[sz]ed|does not have (access|permission)|permission|forbidden|authenticat/i;

/**
 * A GraphQL 200's accounts (Containers and Workers AI ask the same way), or why there are none:
 * - any error message that refuses (GQL_REFUSED; Cloudflare may put it in any of them) is a refusal
 *   (not retried; the day is recorded as no access);
 * - any other error, with or without data (`{viewer:null}`, or an account whose field is null), and
 *   an answer without an accounts array throw retryable: a passing failure, tried again, never read
 *   as $0;
 * - an empty accounts list is a refusal: the token cannot see the account (a token of another one).
 * The caller still checks that its field (`c`, `ai`) is an array before reading rows.
 */
export function gqlAccounts<A>(body: { data?: { viewer?: { accounts?: A[] | null } | null } | null; errors?: { message?: string }[] | null }): A[] {
  const messages = (body.errors ?? []).map((e) => String(e?.message ?? '').slice(0, 160)).filter(Boolean);
  const refused = messages.find((m) => GQL_REFUSED.test(m));
  if (refused) throw new ProductFetchError(`Cloudflare GraphQL: ${refused}`, false, undefined, true);
  if (body.errors?.length) throw new ProductFetchError(`Cloudflare GraphQL: ${messages[0] ?? 'error'}`, true);
  const accounts = body.data?.viewer?.accounts;
  if (!Array.isArray(accounts)) throw new ProductFetchError('Cloudflare GraphQL: no accounts in the answer', true);
  if (!accounts.length) throw new ProductFetchError('Cloudflare GraphQL returned empty accounts (wrong account for this token)', false, undefined, true);
  return accounts;
}

function httpError(what: string, status: number): ProductFetchError {
  return new ProductFetchError(`${what} answered HTTP ${status}`, status === 429 || status >= 500, status);
}

// ---------------------------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------------------------

/**
 * containersUsageAdaptiveGroups is what Cloudflare bills (the container plus its micro VM): CPU as
 * used, memory and disk while an instance runs (byte-seconds), and txBytes, the bytes the container
 * sends (egress, priced by where it ran). Filtered to our applications: the account is shared.
 */
export const CONTAINERS_QUERY = `query Containers($a: String!, $s: Time!, $e: Time!, $apps: [String!]) {
  viewer { accounts(filter: { accountTag: $a }) {
    c: containersUsageAdaptiveGroups(limit: 5000, filter: { datetime_geq: $s, datetime_lt: $e, applicationId_in: $apps }) {
      dimensions { applicationId date region location }
      sum { cpuTimeSec allocatedMemory allocatedDisk txBytes }
    }
  } }
}`;

interface ContainerUsage {
  dimensions: { applicationId: string; date: string; region?: string | null; location?: string | null };
  sum: { cpuTimeSec: number; allocatedMemory: number; allocatedDisk: number; txBytes?: number | null };
}

/** One application's day of container usage in billed units, at list price. */
export interface ContainerAppDay {
  day: string;
  app: string;
  env: Exclude<CostEnv, 'account'>;
  vcpuS: number;
  memoryGibS: number;
  diskGbS: number;
  egressGb: Record<ContainerEgressGroup, number>;
  cost: number;
}

const GIB = 1024 ** 3;

/** The list price of a container usage (no allowance: admin-api applies those to the month), at `prices` (default: built-in). */
export function containerCost(u: Pick<ContainerAppDay, 'vcpuS' | 'memoryGibS' | 'diskGbS' | 'egressGb'>, prices: ContainerPrices = CONTAINER_PRICES): number {
  return round6(
    u.vcpuS * prices.vcpuSecond +
      u.memoryGibS * prices.gibSecond +
      u.diskGbS * prices.gbSecond +
      u.egressGb.na_eu * prices.egressGb.na_eu +
      u.egressGb.oc_kr_tw * prices.egressGb.oc_kr_tw +
      u.egressGb.other * prices.egressGb.other,
  );
}

/** One day of container usage per application, at that day's rates; rows of applications that are not ours are dropped. */
export function containerAppDays(day: string, rows: ContainerUsage[], apps: Map<string, string>, rates?: CostRatesSetting | null): ContainerAppDay[] {
  const prices = containerPricesOf(resolveCostRates(day, rates));
  const byApp = new Map<string, ContainerAppDay>();
  for (const r of rows) {
    const name = apps.get(String(r.dimensions.applicationId));
    const env = name ? (envOfName(name) as ContainerAppDay['env'] | null) : null;
    if (!name || !env || r.dimensions.date !== day) continue;
    const a = byApp.get(name) ?? { day, app: name, env, vcpuS: 0, memoryGibS: 0, diskGbS: 0, egressGb: { na_eu: 0, oc_kr_tw: 0, other: 0 }, cost: 0 };
    a.vcpuS += num(r.sum.cpuTimeSec);
    a.memoryGibS += num(r.sum.allocatedMemory) / GIB;
    a.diskGbS += num(r.sum.allocatedDisk) / 1e9;
    a.egressGb[containerEgressGroup(r.dimensions.region, r.dimensions.location)] += num(r.sum.txBytes) / 1e9;
    byApp.set(name, a);
  }
  return [...byApp.values()].map((a) => ({
    ...a,
    vcpuS: round6(a.vcpuS),
    memoryGibS: round6(a.memoryGibS),
    diskGbS: round6(a.diskGbS),
    egressGb: { na_eu: round6(a.egressGb.na_eu), oc_kr_tw: round6(a.egressGb.oc_kr_tw), other: round6(a.egressGb.other) },
    cost: containerCost(a, prices),
  }));
}

/**
 * The env totals (cost_product_daily, list price; quantity is vCPU-seconds) from the per-app days,
 * each app's usage priced at the day's rates (`rates`: cost_settings 'rates'; built-in when absent).
 */
export function priceContainers(day: string, appDays: ContainerAppDay[], rates?: CostRatesSetting | null): ProductRow[] {
  const prices = containerPricesOf(resolveCostRates(day, rates));
  const byEnv = new Map<CostEnv, { vcpu: number; cost: number }>();
  for (const a of appDays) {
    if (a.day !== day) continue;
    const e = byEnv.get(a.env) ?? { vcpu: 0, cost: 0 };
    e.vcpu += a.vcpuS;
    e.cost += containerCost(a, prices);
    byEnv.set(a.env, e);
  }
  return [...byEnv].map(([env, e]) => ({ day, env, product: 'containers', quantity: round6(e.vcpu), unit: 'vCPU-s', cost: round6(e.cost), source: 'cloudflare-graphql' }));
}

export interface ContainersResult {
  apps: ContainerAppDay[];
  rows: ProductRow[];
}

/**
 * One day of our containers. The applications listing needs Containers Read and the usage needs
 * Account Analytics Read: a refused listing is a ProductFetchError with its status (403), so the
 * job flags the missing permission instead of showing $0 for the biggest line of the bill.
 */
export async function fetchContainers(token: string, accountId: string, day: string, envs: readonly string[], fetchImpl: typeof fetch, rates?: CostRatesSetting | null): Promise<ContainersResult> {
  const auth = { Authorization: `Bearer ${token}` };
  const list = await fetchImpl(`${CF_API}/accounts/${accountId}/containers/applications`, { headers: auth });
  // No listing for this account and token: a refusal of the day like a 403 (recorded as tried, not asked again every hour)
  if (list.status === 404) throw new ProductFetchError('Containers list answered HTTP 404 (no Containers on the account, or the listing moved)', false, 404, true);
  if (list.status === 401 || list.status === 403) throw new ProductFetchError(`Containers list answered HTTP ${list.status}: the token needs Containers Read`, false, list.status);
  if (!list.ok) throw httpError('Containers list', list.status);
  const listed = ((await list.json().catch(() => ({}))) as { result?: { id?: string; name?: string }[] }).result ?? [];
  const apps = new Map<string, string>();
  for (const a of listed) {
    const name = String(a.name ?? '');
    const env = envOfName(name);
    if (a.id && env && isAlUmmahName(name) && envs.includes(env)) apps.set(String(a.id), name);
  }
  if (!apps.size) return { apps: [], rows: [] };
  const res = await fetchImpl(GRAPHQL_URL, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: CONTAINERS_QUERY, variables: { a: accountId, s: `${day}T00:00:00Z`, e: dayEnd(day), apps: [...apps.keys()] } }),
  });
  if (res.status === 401 || res.status === 403) throw new ProductFetchError(`Cloudflare GraphQL answered HTTP ${res.status}`, false, res.status);
  if (!res.ok) throw httpError('Cloudflare GraphQL', res.status);
  const body = (await res.json().catch(() => ({}))) as { data?: { viewer?: { accounts?: { c?: ContainerUsage[] | null }[] } } | null; errors?: { message?: string }[] | null };
  // As fetchAiUsage: a GraphQL 200 that refuses (no Account Analytics Read), or no account at all, is a refusal
  const usage = gqlAccounts(body)[0]?.c;
  // As fetchAnalyticsBill: a field that is not a list is not an empty day
  if (!Array.isArray(usage)) throw new ProductFetchError('Cloudflare GraphQL: no Containers usage in the answer', true);
  const appDays = containerAppDays(day, usage, apps, rates);
  return { apps: appDays, rows: priceContainers(day, appDays, rates) };
}

export async function upsertContainerDays(db: D1Database, days: ContainerAppDay[], now: Date): Promise<number> {
  if (!days.length) return 0;
  const sql = `INSERT INTO container_usage_daily (day, app, env, vcpu_s, memory_gib_s, disk_gb_s, egress_na_eu_gb, egress_oc_kr_tw_gb, egress_other_gb, cost_usd, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, app) DO UPDATE SET env = excluded.env, vcpu_s = excluded.vcpu_s, memory_gib_s = excluded.memory_gib_s, disk_gb_s = excluded.disk_gb_s,
      egress_na_eu_gb = excluded.egress_na_eu_gb, egress_oc_kr_tw_gb = excluded.egress_oc_kr_tw_gb, egress_other_gb = excluded.egress_other_gb, cost_usd = excluded.cost_usd, updated_at = excluded.updated_at`;
  await db.batch(days.map((a) => db.prepare(sql).bind(a.day, a.app, a.env, a.vcpuS, a.memoryGibS, a.diskGbS, a.egressGb.na_eu, a.egressGb.oc_kr_tw, a.egressGb.other, a.cost, now.toISOString())));
  return days.length;
}

// ---------------------------------------------------------------------------------------------
// Account billable usage (every project on the shared account)
// ---------------------------------------------------------------------------------------------

/** Cloudflare billable usage record, limited to the FOCUS fields we read. */
interface BillableUsageRecord {
  BillingPeriodStart?: string;
  BillingPeriodEnd?: string;
  BillingCurrency?: string;
  ChargePeriodStart?: string;
  ChargePeriodEnd?: string;
  PricingQuantity?: number;
  PricingUnit?: string;
  BilledCost?: number;
  ConsumedQuantity?: number;
  ConsumedUnit?: string;
  x_BillableMetricId?: string;
  x_BillableMetricName?: string;
}

export interface AccountUsageRow {
  day: string;
  metricId: string;
  metricName: string;
  meter: CfMeterKey | null;
  quantity: number;
  unit: string | null;
}

/** Billable usage records → one row per UTC day and metric (quantities summed, in the meter's unit when known). */
export function accountUsageRows(records: BillableUsageRecord[]): AccountUsageRow[] {
  const out = new Map<string, AccountUsageRow>();
  for (const r of records) {
    const day = String(r.ChargePeriodStart ?? '').slice(0, 10);
    const name = String(r.x_BillableMetricName ?? '').slice(0, 120);
    const id = String(r.x_BillableMetricId ?? name).slice(0, 120);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !id) continue;
    const meter = cfMeterOfBillingName(name);
    const q = num(r.ConsumedQuantity);
    const quantity = meter ? toMeterUnit(meter, q, r.ConsumedUnit) : q;
    const key = `${day}|${id}`;
    const row = out.get(key) ?? { day, metricId: id, metricName: name, meter, quantity: 0, unit: meter ? null : (r.ConsumedUnit ?? null) };
    row.quantity = round6(row.quantity + quantity);
    out.set(key, row);
  }
  return [...out.values()];
}

/** Only records in the active Workers period belong in the allowance meter. */
export function accountBill(records: BillableUsageRecord[], now: Date): CfAccountBill | null {
  const workers = records.find((r) => r.BillingPeriodStart && r.BillingPeriodEnd &&
    cfMeterOfBillingName(r.x_BillableMetricName ?? '') === 'workers_requests' &&
    Date.parse(r.BillingPeriodStart) <= +now && +now < Date.parse(r.BillingPeriodEnd));
  if (!workers?.BillingPeriodStart || !workers.BillingPeriodEnd) return null;
  const start = new Date(workers.BillingPeriodStart).toISOString();
  const end = new Date(workers.BillingPeriodEnd).toISOString();
  const lines = new Map<string, CfAccountBill['lines'][number]>();
  let through = Date.parse(start);
  for (const r of records) {
    if (Date.parse(r.BillingPeriodStart ?? '') !== Date.parse(start) ||
        Date.parse(r.BillingPeriodEnd ?? '') !== Date.parse(end) ||
        r.BillingCurrency !== workers.BillingCurrency || !r.x_BillableMetricName ||
        typeof r.ConsumedQuantity !== 'number') continue;
    const name = r.x_BillableMetricName;
    const meter = cfMeterOfBillingName(name);
    const unit = r.ConsumedUnit || null;
    const pricingUnit = r.PricingUnit || null;
    const metric = r.x_BillableMetricId ?? name;
    const id = JSON.stringify([metric, unit, pricingUnit]);
    const line = lines.get(id) ?? { id, name, meter, unit, pricingUnit, used: 0, billable: 0, cost: 0 };
    line.used += r.ConsumedQuantity;
    line.billable = line.billable === null || typeof r.PricingQuantity !== 'number' ? null : line.billable + r.PricingQuantity;
    line.cost = line.cost === null || typeof r.BilledCost !== 'number' ? null : line.cost + r.BilledCost;
    lines.set(id, line);
    const chargeEnd = Date.parse(r.ChargePeriodEnd ?? '');
    if (Number.isFinite(chargeEnd)) through = Math.max(through, Math.min(+now, chargeEnd));
  }
  return { start, end, through: new Date(through).toISOString(), currency: workers.BillingCurrency ?? null, lines: [...lines.values()] };
}

/**
 * The month so far of the whole account's billable usage (needs Billing Read). Account totals are
 * optional, so a refusal is an answer, not an error: 'no_access' when the token may not read billing
 * (401/403; the Costs page names the permission), 'unavailable' when Cloudflare does not serve the
 * endpoint to this account (404: it is an alpha, restricted API), so neither flags the Errors page.
 */
export async function fetchAccountUsage(token: string, accountId: string, from: string, to: string, fetchImpl: typeof fetch, now: Date): Promise<{ rows: AccountUsageRow[]; bill: CfAccountBill | null } | 'no_access' | 'unavailable'> {
  const url = `${CF_API}/accounts/${accountId}/billable/usage`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  // GET only returns consumption. The read-only POST returns Cloudflare's rated pricing and costs.
  const rated = await fetchImpl(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      Metric: 'cost',
      Granularity: 'DAILY',
      TimePeriod: { From: `${from}T00:00:00Z`, To: `${to}T00:00:00Z` },
    }),
  });
  const read = async (res: Response): Promise<BillableUsageRecord[] | 'no_access' | 'unavailable'> => {
    if (res.status === 401 || res.status === 403) return 'no_access';
    if (res.status === 404) return 'unavailable';
    if (!res.ok) throw httpError('Cloudflare billable usage', res.status);
    const body = (await res.json().catch(() => ({}))) as { result?: BillableUsageRecord[] | null; success?: boolean };
    if (body.success === false || !Array.isArray(body.result)) throw new ProductFetchError('Cloudflare billable usage had no result list', false);
    return body.result;
  };
  let records = await read(rated);
  if (Array.isArray(records) && !accountBill(records, now)) {
    // Cloudflare can return an empty rated result when the account's data source only supports usage.
    records = await read(await fetchImpl(`${url}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { headers }));
  }
  if (!Array.isArray(records)) return records;
  return { rows: accountUsageRows(records), bill: accountBill(records, now) };
}

/** Whole-account Workers Analytics, including invocations without script attribution. */
export async function fetchAnalyticsBill(token: string, accountId: string, now: Date, cycleDay: number, fetchImpl: typeof fetch): Promise<CfAccountBill | null> {
  const { start, end } = cloudflareBillingPeriod(now, cycleDay);
  const through = now.toISOString();
  const query = `query($a:String!,$s:Time!,$e:Time!) {
    viewer { accounts(filter:{accountTag:$a}) {
      workersInvocationsAdaptive(limit:1, filter:{datetime_geq:$s,datetime_lt:$e}) { sum { requests cpuTimeUs } }
    } }
  }`;
  const res = await fetchImpl(GRAPHQL_URL, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { a: accountId, s: start, e: through } }),
  });
  if (!res.ok) return null;
  const result = await res.json().catch(() => null) as { errors?: unknown[]; data?: { viewer?: { accounts?: { workersInvocationsAdaptive?: { sum: { requests?: number; cpuTimeUs?: number } }[] }[] } } } | null;
  const totals = result?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
  if (result?.errors?.length || !Array.isArray(totals)) return null;
  const requests = totals[0]?.sum?.requests ?? (totals.length === 0 ? 0 : null);
  if (requests === null || !Number.isFinite(requests)) return null;
  const lines: CfAccountBill['lines'] = [
    { id: 'workers_requests', name: 'Workers requests', meter: 'workers_requests', used: requests, unit: 'Requests', billable: null, pricingUnit: null, cost: null },
  ];
  const cpu = totals[0]?.sum?.cpuTimeUs;
  if (typeof cpu === 'number' && Number.isFinite(cpu)) {
    lines.push({ id: 'workers_cpu_ms', name: 'Workers CPU time', meter: 'workers_cpu_ms', used: cpu / 1000, unit: 'Milliseconds', billable: null, pricingUnit: null, cost: null });
  }
  return { start, end, through, currency: null, analyticsCycleDay: cycleDay, lines };
}


export async function upsertAccountUsage(db: D1Database, rows: AccountUsageRow[], now: Date): Promise<number> {
  if (!rows.length) return 0;
  const sql = `INSERT INTO cf_account_usage_daily (day, metric_id, metric_name, meter, quantity, unit, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, metric_id) DO UPDATE SET metric_name = excluded.metric_name, meter = excluded.meter, quantity = excluded.quantity, unit = excluded.unit, updated_at = excluded.updated_at`;
  const statements = rows.map((r) => db.prepare(sql).bind(r.day, r.metricId, r.metricName, r.meter, r.quantity, r.unit, now.toISOString()));
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
  return rows.length;
}

// ---------------------------------------------------------------------------------------------
// Bunny
// ---------------------------------------------------------------------------------------------

export const BUNNY_BILLING_URL = 'https://api.bunny.net/billing';

/**
 * The day's Bunny cost: this month's charges so far minus what the month's earlier rows already
 * hold (never negative; a credit shows as 0).
 */
export function bunnyDayRow(day: string, monthCharges: number, earlierInMonth: number): ProductRow {
  return { day, env: 'account', product: 'bunny', quantity: round6(monthCharges), unit: 'usd-month-to-date', cost: round6(Math.max(0, monthCharges - earlierInMonth)), source: 'bunny-billing' };
}

export async function fetchBunnyMonthCharges(key: string, fetchImpl: typeof fetch): Promise<number> {
  const res = await fetchImpl(BUNNY_BILLING_URL, { headers: { AccessKey: key, Accept: 'application/json' } });
  if (res.status === 401 || res.status === 403) throw new ProductFetchError('Bunny refused the key (HTTP ' + res.status + ')', false);
  if (!res.ok) throw httpError('Bunny billing', res.status);
  const body = (await res.json().catch(() => ({}))) as { ThisMonthCharges?: unknown };
  if (typeof body.ThisMonthCharges !== 'number') throw new ProductFetchError('Bunny billing had no ThisMonthCharges', false);
  return body.ThisMonthCharges;
}

// ---------------------------------------------------------------------------------------------
// Resend
// ---------------------------------------------------------------------------------------------

export const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
/** At most this many pages of 100 per run (Resend allows 2 requests a second). */
export const RESEND_MAX_PAGES = 60;

interface ResendList {
  data?: { id: string; created_at: string }[];
  has_more?: boolean;
}

/** Resend timestamps look like '2026-11-13 23:59:10.123456+00' (Postgres style); NaN when unreadable. */
export function parseResendTime(text: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}(:?\d{2})?)?$/.exec(String(text).trim());
  if (!m) return Date.parse(text);
  const ms = m[3] ? m[3].slice(0, 4) : '';
  let zone = m[4] ?? 'Z';
  if (/^[+-]\d{2}$/.test(zone)) zone += ':00';
  else if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  return Date.parse(`${m[1]}T${m[2]}${ms}${zone}`);
}

/** Emails created on `day` (UTC), paging newest first until the list is older than the day. */
export async function countResendEmails(key: string, day: string, fetchImpl: typeof fetch, pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<{ count: number; complete: boolean }> {
  const start = Date.parse(`${day}T00:00:00Z`);
  const end = start + 86_400_000;
  let after: string | undefined;
  let count = 0;
  for (let page = 0; page < RESEND_MAX_PAGES; page++) {
    if (page > 0) await pause(550);
    const url = `${RESEND_EMAILS_URL}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` } });
    if (res.status === 401 || res.status === 403) throw new ProductFetchError('Resend refused the key; listing emails needs a full-access key (HTTP ' + res.status + ')', false);
    if (!res.ok) throw httpError('Resend emails', res.status);
    const body = (await res.json().catch(() => ({}))) as ResendList;
    const items = body.data ?? [];
    for (const e of items) {
      const t = parseResendTime(e.created_at);
      if (t >= start && t < end) count++;
    }
    const oldest = items.length ? parseResendTime(items[items.length - 1]!.created_at) : 0;
    if (!body.has_more || !items.length || oldest < start) return { count, complete: true };
    after = items[items.length - 1]!.id;
  }
  return { count, complete: false };
}

/**
 * The day's Resend cost: the plan fee spread over the month's days, plus the overage this day
 * added (emails over the plan's monthly allowance, counting the month's earlier days first).
 */
export function resendDayRow(day: string, emails: number, earlierEmailsInMonth: number, plan: ResendPlan): ProductRow {
  const p = RESEND_PLANS[plan] ?? RESEND_PLANS.free;
  const d = new Date(`${day}T00:00:00Z`);
  const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  const over = (n: number) => Math.max(0, n - p.included);
  const overage = ((over(earlierEmailsInMonth + emails) - over(earlierEmailsInMonth)) / 1000) * p.overagePer1000;
  return { day, env: 'account', product: 'resend', quantity: emails, unit: 'emails', cost: round6(p.monthlyUsd / daysInMonth + overage), source: 'resend-emails' };
}

// ---------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------

export async function upsertProductRows(db: D1Database, rows: ProductRow[], now: Date): Promise<number> {
  if (!rows.length) return 0;
  const sql = `INSERT INTO cost_product_daily (day, env, product, quantity, unit, cost_usd, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (day, env, product) DO UPDATE SET quantity = excluded.quantity, unit = excluded.unit, cost_usd = excluded.cost_usd, source = excluded.source, updated_at = excluded.updated_at`;
  await db.batch(rows.map((r) => db.prepare(sql).bind(r.day, r.env, r.product, r.quantity, r.unit, r.cost, r.source, now.toISOString())));
  return rows.length;
}

/** Sum of a product's cost (or quantity) on the month's days before `day`. */
export async function monthBefore(db: D1Database, product: string, day: string, column: 'cost_usd' | 'quantity'): Promise<number> {
  const row = await db
    .prepare(`SELECT SUM(${column === 'cost_usd' ? 'cost_usd' : 'quantity'}) AS v FROM cost_product_daily WHERE product = ? AND env = 'account' AND day >= ? AND day < ?`)
    .bind(product, `${day.slice(0, 7)}-01`, day)
    .first<{ v: number | null }>();
  return num(row?.v);
}
