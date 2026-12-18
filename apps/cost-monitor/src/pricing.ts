/**
 * List prices, USD, from the admin-managed rates (packages/shared-types cost-rates.ts: the built-in
 * baseline and schedule, then Costs → Settings → Rates in cost_settings 'rates'), never written here.
 * Estimates only: the account-level included allowances are not subtracted per resource (the
 * account is shared with other projects; cost spec §3.4 covers "our share"), so these numbers are
 * an upper bound and are labelled "estimated" in the admin. admin-api applies the allowances.
 */
import { COST_RATES_SETTING_KEY, parseCostRatesSetting, resolveCostRates, type CostRateKey, type CostRatesSetting } from '@al-ummah/shared-types';
import type { ResourceKind } from './manifest';
import { logger } from './logger';

export type CostRates = Record<CostRateKey, number>;

/** The per-resource price list from one rate map (each Cloudflare rate is per its meter's unit). */
export function pricesFromRates(r: CostRates) {
  return {
    workerRequestPerMillion: r.workers_requests,
    workerCpuMsPerMillion: r.workers_cpu_ms,
    d1RowsReadPerMillion: r.d1_rows_read,
    d1RowsWrittenPerMillion: r.d1_rows_written,
    d1GbMonth: r.d1_storage_gb,
    r2GbMonth: r.r2_storage_gb,
    r2ClassAPerMillion: r.r2_class_a,
    r2ClassBPerMillion: r.r2_class_b,
    /** A delivered message is a write, a read and a delete: three billable operations. */
    queueOperationsPerMillion: r.queues_operations,
    kvReadsPerMillion: r.kv_reads,
    /** Writes, deletes and lists are all billed at this price. */
    kvWritesPerMillion: r.kv_writes,
    kvGbMonth: r.kv_storage_gb,
    doRequestsPerMillion: r.do_requests,
    doGbSecondsPerMillion: r.do_gb_seconds,
    doStorageReadUnitsPerMillion: r.do_storage_reads,
    doStorageWriteUnitsPerMillion: r.do_storage_writes,
    doStorageDeletesPerMillion: r.do_storage_deletes,
    doRowsReadPerMillion: r.do_rows_read,
    doRowsWrittenPerMillion: r.do_rows_written,
    doStorageGbMonth: r.do_storage_gb,
    doSqlStorageGbMonth: r.do_sql_storage_gb,
    /** Images binding transformations (unique, billable), per thousand. */
    imageTransformsPerThousand: r.images_transformations,
    /** Workers Logs events (an invocation log plus each console line). */
    logEventsPerMillion: r.logs_events,
    /** Requests of Workers with Logpush on (Workers Trace Events Logpush). */
    logpushRequestsPerMillion: r.logpush_requests,
  };
}
export type Prices = ReturnType<typeof pricesFromRates>;

/** The built-in prices of today, before any admin change (tests and callers without the setting). */
export const PRICES: Prices = pricesFromRates(resolveCostRates(new Date().toISOString()));
const DEFAULT_PRICES = PRICES;

/** Workers Paid: the monthly subscription every account pays, whatever the usage (built-in default). */
export const PLAN_BASE_USD = resolveCostRates(new Date().toISOString()).workers_paid_base_usd;

/**
 * cost_settings 'rates' (Costs → Settings → Rates), read once per collection run. Unset, unreadable
 * or not migrated is the built-in defaults: a cost estimate never fails on it.
 */
export async function loadRatesSetting(db: D1Database | undefined): Promise<CostRatesSetting | null> {
  if (!db) return null;
  try {
    const row = await db.prepare('SELECT value FROM cost_settings WHERE key = ?').bind(COST_RATES_SETTING_KEY).first<{ value: string }>();
    return row?.value ? parseCostRatesSetting(row.value) : null;
  } catch (error) {
    logger.debug('[ops] Cost rates not read; built-in rates', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const GB = 1024 ** 3;
const DAYS_PER_MONTH = 30;

export interface DayUsage {
  requests?: number | null;
  /** Worker CPU: request count × p50 µs is the closest per-day figure we keep. */
  cpu_p50?: number | null;
  reads?: number | null;
  writes?: number | null;
  stored_bytes?: number | null;
  /** Durable Object duration. */
  gb_seconds?: number | null;
  /** Worker CPU as billed (sum, ms); preferred over requests × p50 when collected. */
  cpu_ms?: number | null;
  log_events?: number | null;
  logpush_requests?: number | null;
  rows_read?: number | null;
  rows_written?: number | null;
  deletes?: number | null;
  sql_stored_bytes?: number | null;
  image_transforms?: number | null;
}

/** Estimated cost of one resource for one day. */
export function dayCost(kind: ResourceKind, u: DayUsage, rates?: CostRates): number {
  const PRICES = rates ? pricesFromRates(rates) : DEFAULT_PRICES;
  const n = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  let usd = 0;
  switch (kind) {
    case 'worker': {
      usd += (n(u.requests) / 1e6) * PRICES.workerRequestPerMillion;
      const cpuMs = typeof u.cpu_ms === 'number' && Number.isFinite(u.cpu_ms) ? u.cpu_ms : (n(u.requests) * n(u.cpu_p50)) / 1000;
      usd += (cpuMs / 1e6) * PRICES.workerCpuMsPerMillion;
      usd += (n(u.log_events) / 1e6) * PRICES.logEventsPerMillion + (n(u.logpush_requests) / 1e6) * PRICES.logpushRequestsPerMillion;
      usd += (n(u.image_transforms) / 1000) * PRICES.imageTransformsPerThousand;
      break;
    }
    case 'd1':
      usd += (n(u.reads) / 1e6) * PRICES.d1RowsReadPerMillion + (n(u.writes) / 1e6) * PRICES.d1RowsWrittenPerMillion;
      usd += ((n(u.stored_bytes) / GB) * PRICES.d1GbMonth) / DAYS_PER_MONTH;
      break;
    case 'r2':
      usd += (n(u.writes) / 1e6) * PRICES.r2ClassAPerMillion + (n(u.reads) / 1e6) * PRICES.r2ClassBPerMillion;
      usd += ((n(u.stored_bytes) / GB) * PRICES.r2GbMonth) / DAYS_PER_MONTH;
      break;
    case 'queue':
      usd += ((n(u.writes) * 3) / 1e6) * PRICES.queueOperationsPerMillion;
      break;
    case 'kv':
      usd += (n(u.reads) / 1e6) * PRICES.kvReadsPerMillion + (n(u.writes) / 1e6) * PRICES.kvWritesPerMillion;
      usd += ((n(u.stored_bytes) / GB) * PRICES.kvGbMonth) / DAYS_PER_MONTH;
      break;
    case 'do':
      usd += (n(u.requests) / 1e6) * PRICES.doRequestsPerMillion + (n(u.gb_seconds) / 1e6) * PRICES.doGbSecondsPerMillion;
      usd += (n(u.reads) / 1e6) * PRICES.doStorageReadUnitsPerMillion + (n(u.writes) / 1e6) * PRICES.doStorageWriteUnitsPerMillion;
      usd += (n(u.deletes) / 1e6) * PRICES.doStorageDeletesPerMillion;
      usd += (n(u.rows_read) / 1e6) * PRICES.doRowsReadPerMillion + (n(u.rows_written) / 1e6) * PRICES.doRowsWrittenPerMillion;
      usd += ((n(u.stored_bytes) / GB) * PRICES.doStorageGbMonth + (n(u.sql_stored_bytes) / GB) * PRICES.doSqlStorageGbMonth) / DAYS_PER_MONTH;
      break;
  }
  return Math.round(usd * 1e6) / 1e6;
}
