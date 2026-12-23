/**
 * Cloudflare billed estimate (COST-GAPS): the month's al-ummah usage per billed meter, read from
 * the collector's ops_daily, turned into what Cloudflare charges after the account's included
 * usage (packages/shared-types cost-billing.ts, reconciled against the owner's invoice).
 *
 * ops_daily.cost_usd stays the list price per resource-day (drivers, movers, spikes); the budget,
 * its projection and the alerts use this billed estimate for Cloudflare.
 *
 * The account is shared with other projects, so this is Al Ummah Now's share at billed rates: the
 * invoice also carries the other projects' usage (Browser Run hours, for one, are not ours) and
 * runs on Cloudflare's billing cycle, not the calendar month used here.
 */
import { billLine, billMonth, paceScale, toMeterUnit, type CfAccountBill, COST_ALERT_DEFAULTS, CF_METERS, CF_PRODUCT_METERS, CONTAINER_METERS, LOG_EVENTS_PER_REQUEST, type BillOptions, type CfBill, type CfMeter, type CfMeterKey } from '@al-ummah/shared-types';
import { logger } from './logger';
import { steadyMean } from './steady';
import type { D1Database } from './types';

export type MeterUsage = Partial<Record<CfMeterKey, number>>;

interface KindDay {
  day: string;
  kind: string;
  requests: number | null;
  cpu_ms: number | null;
  reads: number | null;
  writes: number | null;
  kv_lists: number | null;
  kv_deletes: number | null;
  log_events: number | null;
  logpush_requests: number | null;
  gb_seconds: number | null;
  stored_bytes: number | null;
  rows_read?: number | null;
  rows_written?: number | null;
  deletes?: number | null;
  sql_stored_bytes?: number | null;
  image_transforms?: number | null;
}

const GB = 1024 ** 3;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** Storage meters hold GB on that day; a month's GB-months are their sum over the days of the month. */
export const STORAGE_METERS: CfMeterKey[] = ['d1_storage_gb', 'r2_storage_gb', 'kv_storage_gb', 'do_storage_gb', 'do_sql_storage_gb'];
/** Meters whose allowance is per UTC day (Workers AI): billed from each day's usage, not the month's sum. */
export const PER_DAY_METERS = (Object.keys(CF_METERS) as CfMeterKey[]).filter((k) => (CF_METERS[k] as { perDay?: boolean }).perDay);

/** One day of one kind's totals → that day's usage per meter. */
export function meterUsageOf(k: Omit<KindDay, 'day'>): MeterUsage {
  switch (k.kind) {
    case 'worker':
      return { workers_requests: num(k.requests), workers_cpu_ms: num(k.cpu_ms), logs_events: num(k.log_events), logpush_requests: num(k.logpush_requests), images_transformations: num(k.image_transforms) };
    case 'd1':
      return { d1_rows_read: num(k.reads), d1_rows_written: num(k.writes), d1_storage_gb: num(k.stored_bytes) / GB };
    case 'r2':
      return { r2_class_a: num(k.writes), r2_class_b: num(k.reads), r2_storage_gb: num(k.stored_bytes) / GB };
    case 'kv':
      return {
        kv_reads: num(k.reads),
        kv_writes: Math.max(0, num(k.writes) - num(k.kv_lists) - num(k.kv_deletes)),
        kv_lists: num(k.kv_lists),
        kv_deletes: num(k.kv_deletes),
        kv_storage_gb: num(k.stored_bytes) / GB,
      };
    case 'queue':
      // A delivered message is a write, a read and a delete
      return { queues_operations: num(k.writes) * 3 };
    case 'do':
      return {
        do_requests: num(k.requests),
        do_gb_seconds: num(k.gb_seconds),
        do_storage_reads: num(k.reads),
        do_storage_writes: num(k.writes),
        do_storage_deletes: num(k.deletes),
        do_rows_read: num(k.rows_read),
        do_rows_written: num(k.rows_written),
        do_storage_gb: num(k.stored_bytes) / GB,
        do_sql_storage_gb: num(k.sql_stored_bytes) / GB,
      };
    default:
      return {};
  }
}

const addInto = (into: MeterUsage, from: MeterUsage, factor = 1) => {
  for (const [k, v] of Object.entries(from) as [CfMeterKey, number][]) into[k] = (into[k] ?? 0) + v * factor;
};

/** One day of our containers (container_usage_daily, every app) → that day's usage per container meter. */
export interface ContainerDayTotals {
  day: string;
  vcpu_s: number | null;
  memory_gib_s: number | null;
  disk_gb_s: number | null;
  egress_na_eu_gb: number | null;
  egress_oc_kr_tw_gb: number | null;
  egress_other_gb: number | null;
}

export function containerMeterUsage(c: Omit<ContainerDayTotals, 'day'>): MeterUsage {
  return {
    containers_vcpu_s: num(c.vcpu_s),
    containers_memory_gib_s: num(c.memory_gib_s),
    containers_disk_gb_s: num(c.disk_gb_s),
    containers_egress_na_eu_gb: num(c.egress_na_eu_gb),
    containers_egress_oc_kr_tw_gb: num(c.egress_oc_kr_tw_gb),
    containers_egress_other_gb: num(c.egress_other_gb),
  };
}

async function rowsOf<T>(db: D1Database | undefined, sql: string, ...binds: unknown[]): Promise<T[]> {
  if (!db) return [];
  try {
    return (await db.prepare(sql).bind(...binds).all<T>()).results ?? [];
  } catch (error) {
    logger.warn('[CfBilling] Workers AI usage unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return [];
  }
}

export interface AiNeuronDays {
  /** Neurons Cloudflare measured (@cf/ models, the whole account), on the days the collector read them. */
  measured: Map<string, number>;
  /** Neurons our code recorded (ai_usage_daily, DeepL left out), every day. */
  estimate: Map<string, number>;
}

/**
 * Workers AI Neurons per day: measured where cost_source_days says the collector read the day
 * (a measured day with no rows is a day without inference, 0), our own records elsewhere.
 */
export async function loadAiNeuronDays(costsDb: D1Database | undefined, reportsDb: D1Database | undefined, since: string): Promise<AiNeuronDays> {
  const [measured, estimate] = await Promise.all([
    rowsOf<{ day: string; neurons: number | null }>(
      costsDb,
      `SELECT d.day AS day, SUM(a.neurons) AS neurons FROM cost_source_days d
         LEFT JOIN cf_ai_usage_daily a ON a.day = d.day AND a.account_id = d.account_id AND a.model LIKE '@cf/%'
       WHERE d.source = 'workers_ai' AND d.state IN ('measured', 'final') AND d.day >= ? GROUP BY d.day`,
      since,
    ),
    rowsOf<{ day: string; neurons: number | null }>(reportsDb, "SELECT day, SUM(neurons) AS neurons FROM ai_usage_daily WHERE day >= ? AND model <> 'deepl-pro' GROUP BY day", since),
  ]);
  return { measured: new Map(measured.map((r) => [r.day, num(r.neurons)])), estimate: new Map(estimate.map((r) => [r.day, num(r.neurons)])) };
}

/** The Neurons the bill uses for a day: Cloudflare's when measured, else ours. */
export const aiNeuronsOf = (ai: AiNeuronDays, day: string) => (ai.measured.has(day) ? ai.measured.get(day)! : (ai.estimate.get(day) ?? 0));

/**
 * Per-day meter usage since `since` (every env: the allowances are the account's): Workers, D1,
 * R2, KV, Queues and Durable Objects from ops_daily, Containers from container_usage_daily and
 * Workers AI Neurons measured by Cloudflare (cf_ai_usage_daily) where read, else from REPORTS_DB
 * ai_usage_daily (what our code ran: captions, titles, moderation, review; DeepL is its own vendor). A missing table or database is no usage, never an error.
 */
export async function loadMeterDays(db: D1Database | undefined, since: string, reportsDb?: D1Database): Promise<Map<string, MeterUsage>> {
  const out = new Map<string, MeterUsage>();
  if (!db) return out;
  const into = (day: string, u: MeterUsage) => {
    const d = out.get(day) ?? {};
    addInto(d, u);
    out.set(day, d);
  };
  try {
    const containers = (await db
      .prepare(
        `SELECT day, SUM(vcpu_s) AS vcpu_s, SUM(memory_gib_s) AS memory_gib_s, SUM(disk_gb_s) AS disk_gb_s,
           SUM(egress_na_eu_gb) AS egress_na_eu_gb, SUM(egress_oc_kr_tw_gb) AS egress_oc_kr_tw_gb, SUM(egress_other_gb) AS egress_other_gb
         FROM container_usage_daily WHERE day >= ? GROUP BY day`,
      )
      .bind(since)
      .all<ContainerDayTotals>()).results ?? [];
    for (const c of containers) into(c.day, containerMeterUsage(c));
  } catch (error) {
    logger.warn('[CfBilling] Container usage unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
  }
  // Workers AI: Cloudflare's measured Neurons on the days the collector read them, our records elsewhere (DeepL left out)
  const ai = await loadAiNeuronDays(db, reportsDb, since);
  for (const day of new Set([...ai.measured.keys(), ...ai.estimate.keys()])) into(day, { workers_ai_neurons: aiNeuronsOf(ai, day) });
  let rows: KindDay[] = [];
  try {
    rows =
      (
        await db
          .prepare(
            // Days collected before the billed meters existed: CPU from requests × p50, log events from requests
            `SELECT day, kind, SUM(requests) AS requests,
               SUM(COALESCE(cpu_ms, requests * cpu_p50 / 1000.0)) AS cpu_ms,
               SUM(reads) AS reads, SUM(writes) AS writes, SUM(kv_lists) AS kv_lists, SUM(kv_deletes) AS kv_deletes,
               SUM(CASE WHEN kind = 'worker' THEN COALESCE(log_events, requests * ?) END) AS log_events,
               SUM(logpush_requests) AS logpush_requests, SUM(gb_seconds) AS gb_seconds, SUM(stored_bytes) AS stored_bytes,
               SUM(rows_read) AS rows_read, SUM(rows_written) AS rows_written, SUM(deletes) AS deletes,
               SUM(sql_stored_bytes) AS sql_stored_bytes, SUM(image_transforms) AS image_transforms
             FROM ops_daily WHERE day >= ? GROUP BY day, kind`,
          )
          .bind(LOG_EVENTS_PER_REQUEST, since)
          .all<KindDay>()
      ).results ?? [];
  } catch (error) {
    logger.warn('[CfBilling] Meter usage unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return out;
  }
  for (const r of rows) into(r.day, meterUsageOf(r));
  return out;
}

/** The per-UTC-day usage of the per-day meters on the month's days, for billMonth. */
function dailyOf(days: Map<string, MeterUsage>, month: string, extraDays: MeterUsage[] = []): BillOptions['daily'] {
  const daily: NonNullable<BillOptions['daily']> = {};
  for (const k of PER_DAY_METERS) {
    daily[k] = [...[...days].filter(([d]) => d.startsWith(month)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, u]) => u[k] ?? 0), ...extraDays.map((u) => u[k] ?? 0)];
  }
  return daily;
}

/** The invoice lines of one product (containers, Workers AI) out of a month's bill. */
export function productBilled(bill: CfBill, keys: readonly CfMeterKey[]): number {
  return Math.round(bill.lines.filter((l) => keys.includes(l.key)).reduce((sum, l) => sum + l.cost, 0) * 100) / 100;
}

/** True when the month's usage has container meters (container_usage_daily filled): the billed lines then replace the estimate. */
export const hasContainerUsage = (u: MeterUsage) => CONTAINER_METERS.some((k) => (u[k] ?? 0) > 0);

/** True when the month's usage has Workers AI Neurons: the billed line then replaces the list-price ai days. */
export const hasAiUsage = (u: MeterUsage) => (u.workers_ai_neurons ?? 0) > 0;

/** Lines that are budget parts of their own (containers, Workers AI) rather than the Cloudflare part. */
export const OWN_PART_METERS: readonly CfMeterKey[] = [...CF_PRODUCT_METERS.containers, ...CF_PRODUCT_METERS.workers_ai];

export interface CloudflareBilled {
  month: string;
  /** Month so far: usage, the invoice lines and the billed total after the included usage. */
  mtd: CfBill;
  /** End of month: the month so far plus the last 7 full days' average (without a one-time burst) for the days left. */
  projected: CfBill;
  /** End of month at the month so far's daily rate (the forecast's "linear" figure). */
  linear: CfBill;
  usage: { mtd: MeterUsage; projected: MeterUsage };
}

/**
 * The idle month at billed rates: each meter at its quietest of the last 7 full days, times 30
 * (storage: the latest day's GB, a GB-month), through the same allowances as the invoice. The
 * per-resource idle figures are at list price; this is what the account would actually be billed.
 * `include` picks the meters: the Cloudflare part leaves out containers and Workers AI, which are
 * the idle month's containers and ai parts (billed the same way), so nothing is counted twice.
 */
export function idleBilledCloudflare(days: Map<string, MeterUsage>, now: Date, include: (key: CfMeterKey) => boolean = () => true, meters?: Record<CfMeterKey, CfMeter>): number {
  const today = now.toISOString().slice(0, 10);
  const full = [...days.keys()].filter((d) => d < today).sort().slice(-7);
  if (!full.length) return 0;
  const usage: MeterUsage = {};
  const keys = new Set(full.flatMap((d) => Object.keys(days.get(d)!) as CfMeterKey[]).filter(include));
  for (const k of keys) {
    usage[k] = STORAGE_METERS.includes(k) ? (days.get(full[full.length - 1]!)![k] ?? 0) : Math.min(...full.map((d) => days.get(d)![k] ?? 0)) * 30;
  }
  // Per-day meters: the quietest day, every day of the month
  return billMonth(usage, { daysInMonth: 30, meters, daily: Object.fromEntries(PER_DAY_METERS.filter((k) => keys.has(k)).map((k) => [k, Array.from({ length: 30 }, () => Math.min(...full.map((d) => days.get(d)![k] ?? 0)))])) }).total;
}

/**
 * The month's billed estimate and its projection from per-day meter usage. `coveredUntil` is how
 * far today's collected data reaches (the end of the newest hour in ops_hourly; now by default):
 * storage accrues by time, so today's size counts only for that part of the day, and a collection
 * that stopped earlier (a refused token) shows fewer GB-months, not the same.
 */
export function billedCloudflare(days: Map<string, MeterUsage>, now: Date, coveredUntil: Date = now, meters?: Record<CfMeterKey, CfMeter>): CloudflareBilled {
  const month = now.toISOString().slice(0, 7);
  const today = now.toISOString().slice(0, 10);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const daysElapsed = now.getUTCDate() - 1 + (now.getUTCHours() * 60 + now.getUTCMinutes()) / 1440;
  const daysLeft = Math.max(0, daysInMonth - daysElapsed);
  const mtd: MeterUsage = {};
  // Storage on today's row counts for the part of today the data covers (a whole day on earlier rows)
  const todayStart = Date.parse(`${today}T00:00:00Z`);
  const todayShare = Math.max(0, Math.min(1, (Math.min(coveredUntil.getTime(), now.getTime()) - todayStart) / 86_400_000));
  for (const [day, u] of days) {
    if (!day.startsWith(month)) continue;
    if (day !== today) addInto(mtd, u);
    else for (const [k, v] of Object.entries(u) as [CfMeterKey, number][]) mtd[k] = (mtd[k] ?? 0) + (STORAGE_METERS.includes(k) ? v * todayShare : v);
  }
  // The last 7 full days carried forward (the same rule as the rest of the budget's projection),
  // each meter without its one-time burst (lib/steady.ts: a bulk import's day is not every day)
  const full = [...days.keys()].filter((d) => d < today).sort().slice(-7);
  const avg: MeterUsage = {};
  for (const k of new Set(full.flatMap((d) => Object.keys(days.get(d)!) as CfMeterKey[]))) avg[k] = steadyMean(full.map((d) => days.get(d)![k] ?? 0));
  const projected: MeterUsage = { ...mtd };
  addInto(projected, avg, daysLeft);
  const linear: MeterUsage = {};
  addInto(linear, mtd, daysElapsed > 0 ? daysInMonth / daysElapsed : 1);
  // Storage: GB-days so far plus the latest size for the rest of the month (from where the data stops), over the month's days
  const latest = full.length ? days.get(full[full.length - 1]!)! : {};
  for (const k of STORAGE_METERS) {
    const sofar = mtd[k] ?? 0;
    mtd[k] = sofar / daysInMonth;
    projected[k] = (sofar + (latest[k] ?? 0) * Math.max(0, daysInMonth - (now.getUTCDate() - 1) - todayShare)) / daysInMonth;
    linear[k] = projected[k];
  }
  // Per-day allowances (Workers AI): the month's days so far, then the 7-day average for each day left
  const left = Math.max(0, Math.round(daysLeft));
  const opts = (extra: MeterUsage[]): BillOptions => ({ daysInMonth, meters, daily: dailyOf(days, month, extra) });
  const avgDays = Array.from({ length: left }, () => avg);
  const linearDay: MeterUsage = {};
  addInto(linearDay, mtd, daysElapsed > 0 ? 1 / daysElapsed : 0);
  return {
    month,
    mtd: billMonth(mtd, opts([])),
    projected: billMonth(projected, opts(avgDays)),
    linear: billMonth(linear, opts(Array.from({ length: left }, () => linearDay))),
    usage: { mtd, projected },
  };
}

// ---------------------------------------------------------------------------------------------
// The whole account (shared with other projects) and our containers per application
// ---------------------------------------------------------------------------------------------

export interface AccountUsage {
  /** ok: the token reads billing; no_billing_read: it may not (Account > Billing > Read); unavailable: Cloudflare does not serve the endpoint to the account (404); unknown: never tried. */
  access: 'ok' | 'no_billing_read' | 'unavailable' | 'unknown';
  /** When the collector last tried. */
  at: string | null;
  bill?: CfAccountBill;
  /** The month's usage of the whole account per meter, every project included. */
  byMeter: MeterUsage;
  /** Per-UTC-day totals for per-day meters (Workers AI), so the account's billable tile bills busy days per day too. */
  daily: Partial<Record<CfMeterKey, number[]>>;
  /** Billed lines the model does not know (another product on the account), as Cloudflare states them. */
  other: { name: string; quantity: number; unit: string | null }[];
}

/** The account's billable usage this month (cost-monitor cf_account_usage_daily, Billing Read). */
export async function loadAccountUsage(db: D1Database | undefined, month: string, now = new Date(), cycleDay = COST_ALERT_DEFAULTS.billingCycleStartDay): Promise<AccountUsage> {
  const out: AccountUsage = { access: 'unknown', at: null, byMeter: {}, daily: {}, other: [] };
  if (!db) return out;
  try {
    const state = await db.prepare("SELECT value FROM cost_settings WHERE key = 'account_usage'").first<{ value: string }>();
    const parsed = state ? (JSON.parse(state.value) as { access?: string; at?: string; bill?: CfAccountBill }) : null;
    if (parsed?.access === 'ok' || parsed?.access === 'no_billing_read' || parsed?.access === 'unavailable') out.access = parsed.access;
    out.at = typeof parsed?.at === 'string' ? parsed.at : null;
    if (parsed?.bill && Date.parse(parsed.bill.start) <= +now && +now < Date.parse(parsed.bill.end) &&
        (parsed.bill.analyticsCycleDay === undefined ? out.access === 'ok' : parsed.bill.analyticsCycleDay === cycleDay)) {
      out.bill = parsed.bill;
    }
    const rows = (await db
      .prepare('SELECT day, metric_name, meter, unit, SUM(quantity) AS quantity FROM cf_account_usage_daily WHERE day >= ? AND day < ? GROUP BY day, metric_id, metric_name, meter, unit')
      .bind(`${month}-01`, nextMonth(month))
      .all<{ day: string; metric_name: string; meter: string | null; unit: string | null; quantity: number | null }>()).results ?? [];
    const byDay = new Map<CfMeterKey, Map<string, number>>();
    const otherMap = new Map<string, { name: string; quantity: number; unit: string | null }>();
    for (const r of rows) {
      const q = num(r.quantity);
      if (r.meter && r.meter in CF_METERS) {
        const key = r.meter as CfMeterKey;
        out.byMeter[key] = (out.byMeter[key] ?? 0) + q;
        if (PER_DAY_METERS.includes(key)) {
          const days = byDay.get(key) ?? new Map<string, number>();
          days.set(r.day, (days.get(r.day) ?? 0) + q);
          byDay.set(key, days);
        }
      } else if (q > 0) {
        const name = String(r.metric_name).slice(0, 120);
        const oKey = `${name}\0${r.unit ?? ''}`;
        const prev = otherMap.get(oKey);
        if (prev) prev.quantity += q;
        else otherMap.set(oKey, { name, quantity: q, unit: r.unit });
      }
    }
    for (const [k, days] of byDay) {
      out.daily[k] = [...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
    }
    out.other.push(...otherMap.values());
  } catch (error) {
    logger.warn('[CfBilling] Account usage unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
  }
  return out;
}

const nextMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

export interface ContainerApp {
  app: string;
  env: 'production' | 'stage' | 'qa';
  vcpuS: number;
  memoryGibS: number;
  diskGbS: number;
  egressGb: { na_eu: number; oc_kr_tw: number; other: number };
  /** Month to date at list price, before the account's included usage. */
  listUsd: number;
}

/** Our container applications' month so far (container_usage_daily), biggest first. */
export async function loadContainerApps(db: D1Database | undefined, month: string): Promise<ContainerApp[]> {
  if (!db) return [];
  try {
    const rows = (await db
      .prepare(
        `SELECT app, env, SUM(vcpu_s) AS vcpu_s, SUM(memory_gib_s) AS memory_gib_s, SUM(disk_gb_s) AS disk_gb_s, SUM(egress_na_eu_gb) AS egress_na_eu_gb,
           SUM(egress_oc_kr_tw_gb) AS egress_oc_kr_tw_gb, SUM(egress_other_gb) AS egress_other_gb, SUM(cost_usd) AS cost_usd
         FROM container_usage_daily WHERE day >= ? AND day < ? GROUP BY app, env`,
      )
      .bind(`${month}-01`, nextMonth(month))
      .all<Record<string, number | string | null>>()).results ?? [];
    return rows
      .map((r) => ({
        app: String(r.app),
        env: (['production', 'stage', 'qa'].includes(String(r.env)) ? r.env : 'production') as ContainerApp['env'],
        vcpuS: num(r.vcpu_s),
        memoryGibS: num(r.memory_gib_s),
        diskGbS: num(r.disk_gb_s),
        egressGb: { na_eu: num(r.egress_na_eu_gb), oc_kr_tw: num(r.egress_oc_kr_tw_gb), other: num(r.egress_other_gb) },
        listUsd: Math.round(num(r.cost_usd) * 100) / 100,
      }))
      .sort((a, b) => b.listUsd - a.listUsd || a.app.localeCompare(b.app));
  } catch (error) {
    logger.warn('[CfBilling] Container apps unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return [];
  }
}

/**
 * The account's meters against their allowances. Use and projection share the billing API's scope
 * and reporting cutoff; projectedCost is null until enough of the period has passed (paceScale).
 * `meters`: the meters at the admin-managed rates of the period (default: built-in).
 */
export function accountAllowanceLines(bill: CfAccountBill, meters?: Record<CfMeterKey, CfMeter>) {
  const totals = new Map<CfMeterKey, { used: number; cost: number }>();
  for (const line of bill.lines) {
    if (!line.meter || PER_DAY_METERS.includes(line.meter)) continue;
    const total = totals.get(line.meter) ?? { used: 0, cost: 0 };
    total.used += toMeterUnit(line.meter, line.used, line.unit);
    total.cost += line.cost ?? 0;
    totals.set(line.meter, total);
  }
  const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;
  const daysInMonth = days(bill.start, bill.end);
  const scale = paceScale(days(bill.start, bill.through), daysInMonth);
  return [...totals].map(([key, total]) => ({
    key,
    used: total.used,
    included: CF_METERS[key].included,
    projectedCost: scale === null ? null : billLine(key, total.used * scale, { daysInMonth, meters }).cost,
    account: true,
    analytics: bill.analyticsCycleDay !== undefined,
    billed: (CF_METERS[key] as { billed?: boolean }).billed !== false && total.cost === 0,
  }));
}
