/**
 * Vendor and Cloudflare unit prices, managed by super admins (Costs → Settings → Rates) instead of
 * being written into code (owner rule: never hardcode vendor rates).
 *
 * One rate map holds every price the platform estimates with: each Cloudflare invoice meter (USD per
 * the meter's billing `unit`, the same figure as CF_METERS[key].price), the Workers Paid fee, and
 * the media vendors (Bunny storage, egress and delivery; R2 egress). A rate on a day is resolved
 * in this order, later steps winning:
 *
 *   1. the baseline list prices below (Workers Paid / Bunny, 2026-12)
 *   2. the built-in schedule of announced list-price changes whose date has come (R2 storage
 *      $0.015 → $0.0185 per GB-month on 2027-03-15)
 *   3. the admin's immediate overrides
 *   4. the admin's own scheduled changes whose date has come, oldest first
 *
 * The setting lives in COSTS_DB cost_settings key 'rates' (admin-api writes it, audited, and the
 * cost-monitor collector reads it). api-videos has no COSTS_DB: admin-api mirrors the same JSON to
 * the global_settings bucket at COST_RATES_R2_KEY, which the media delivery collector reads.
 */
import { CF_METER_KEYS, CF_METERS, type CfMeter, type CfMeterKey } from './cost-billing.ts';

/** Media vendor rates beside the Cloudflare meters. */
export const MEDIA_RATE_KEYS = ['bunny_storage_gb_month', 'bunny_regions', 'bunny_egress_gb', 'bunny_delivery_gb_low', 'bunny_delivery_gb_high', 'r2_egress_gb'] as const;
export type MediaRateKey = (typeof MEDIA_RATE_KEYS)[number];

/** Every rate the setting can hold. */
export type CostRateKey = CfMeterKey | MediaRateKey | 'workers_paid_base_usd';
export const COST_RATE_KEYS: readonly CostRateKey[] = [...CF_METER_KEYS, 'workers_paid_base_usd', ...MEDIA_RATE_KEYS];

const RATE_KEY_SET = new Set<string>(COST_RATE_KEYS);
export const isCostRateKey = (v: unknown): v is CostRateKey => typeof v === 'string' && RATE_KEY_SET.has(v);

/** The Costs → Settings groups the rates are shown in. */
export type CostRateGroup = 'storage' | 'compute' | 'ai_media' | 'delivery';
export const COST_RATE_GROUPS: readonly CostRateGroup[] = ['storage', 'compute', 'ai_media', 'delivery'];

const STORAGE_KEYS: readonly CostRateKey[] = [
  'r2_storage_gb', 'r2_class_a', 'r2_class_b', 'd1_rows_read', 'd1_rows_written', 'd1_storage_gb',
  'kv_reads', 'kv_writes', 'kv_deletes', 'kv_lists', 'kv_storage_gb',
  'do_storage_reads', 'do_storage_writes', 'do_storage_deletes', 'do_rows_read', 'do_rows_written', 'do_storage_gb', 'do_sql_storage_gb',
  'artifacts_operations',
];
const AI_MEDIA_KEYS: readonly CostRateKey[] = ['workers_ai_neurons', 'images_transformations', 'browser_hours', 'analytics_engine_writes'];
const DELIVERY_KEYS: readonly CostRateKey[] = [...MEDIA_RATE_KEYS];

/** The group a rate is shown in (everything not storage, AI/media or delivery is compute). */
export function costRateGroup(key: CostRateKey): CostRateGroup {
  if (STORAGE_KEYS.includes(key)) return 'storage';
  if (AI_MEDIA_KEYS.includes(key)) return 'ai_media';
  if (DELIVERY_KEYS.includes(key)) return 'delivery';
  return 'compute';
}

/** How many units a rate is per (1 for per-GB, per-second and the plan fee; 1,000,000 per million requests…). */
export function costRateUnit(key: CostRateKey): number {
  return key in CF_METERS ? CF_METERS[key as CfMeterKey].unit : 1;
}

/**
 * Baseline list prices (USD): every Cloudflare meter at CF_METERS' price, the Workers Paid fee, and
 * Bunny's (storage per GB-month per region, replicated to 2 regions; egress; the delivery band).
 */
export const COST_RATE_BASELINE: Readonly<Record<CostRateKey, number>> = Object.freeze({
  ...(Object.fromEntries(CF_METER_KEYS.map((k) => [k, CF_METERS[k].price])) as Record<CfMeterKey, number>),
  workers_paid_base_usd: 5,
  bunny_storage_gb_month: 0.01,
  bunny_regions: 2,
  bunny_egress_gb: 0.01,
  bunny_delivery_gb_low: 0.005,
  bunny_delivery_gb_high: 0.01,
  r2_egress_gb: 0,
});

export interface ScheduledRateChange {
  /** YYYY-MM-DD (UTC): the first day the rates apply. */
  effectiveDate: string;
  rates: Partial<Record<CostRateKey, number>>;
  note?: string;
}

export interface CostRatesSetting {
  /** Immediate admin overrides (null/omitted falls back to built-in baseline/schedule). */
  overrides: Partial<Record<CostRateKey, number>>;
  /** Admin-scheduled future or historical effective-date rate changes. */
  scheduled: ScheduledRateChange[];
  updatedAt?: string;
  updatedBy?: string | null;
  updatedByName?: string | null;
}

/** Announced list-price changes, applied on their date unless an admin override or schedule says otherwise. */
export const DEFAULT_SCHEDULED_RATES: readonly ScheduledRateChange[] = Object.freeze([
  { effectiveDate: '2027-03-15', rates: { r2_storage_gb: 0.0185 }, note: 'Cloudflare R2 Standard storage list price update' },
]);

/** cost_settings key of the setting (COSTS_DB). */
export const COST_RATES_SETTING_KEY = 'rates';
/** The global_settings R2 mirror, so api-videos reads live admin rates without a COSTS_DB binding. */
export const COST_RATES_R2_KEY = 'ops/cost-rates.json';

/** Limits of the setting. */
export const COST_RATES_MAX_SCHEDULED = 50;
export const COST_RATES_MAX_NOTE = 200;
/** No unit price is anywhere near this (the largest list price is $12.50 per million GB-seconds). */
export const COST_RATE_MAX = 10_000;
const MAX_REGIONS = 20;

export const emptyCostRatesSetting = (): CostRatesSetting => ({ overrides: {}, scheduled: [] });

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isRateDate(v: unknown): v is string {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().startsWith(v);
}

/** Why a rate value is refused (null: fine). */
function rateProblem(key: CostRateKey, v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} must be a number`;
  if (v < 0) return `${key} must not be negative`;
  if (key === 'bunny_regions') return Number.isInteger(v) && v >= 1 && v <= MAX_REGIONS ? null : `bunny_regions must be a whole number from 1 to ${MAX_REGIONS}`;
  if (v > COST_RATE_MAX) return `${key} must be at most ${COST_RATE_MAX}`;
  return null;
}

/** A rate map from input: every key known, every value valid; a string says what is wrong. */
function rateMapOf(input: unknown, where: string, strict: boolean): Partial<Record<CostRateKey, number>> | string {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) return `${where} must be an object of rates`;
  const out: Partial<Record<CostRateKey, number>> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!isCostRateKey(k)) {
      if (strict) return `${where}: unknown rate ${k.slice(0, 60)}`;
      continue;
    }
    // null in overrides means "back to the default": left out
    if (v === null) continue;
    const problem = rateProblem(k, v);
    if (problem) {
      if (strict) return `${where}: ${problem}`;
      continue;
    }
    out[k] = v as number;
  }
  return out;
}

function scheduledOf(input: unknown, strict: boolean): ScheduledRateChange[] | string {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return 'scheduled must be a list';
  if (strict && input.length > COST_RATES_MAX_SCHEDULED) return `At most ${COST_RATES_MAX_SCHEDULED} scheduled changes`;
  const out: ScheduledRateChange[] = [];
  for (const [i, raw] of input.entries()) {
    const where = `scheduled[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (strict) return `${where} must be an object`;
      continue;
    }
    const e = raw as { effectiveDate?: unknown; rates?: unknown; note?: unknown };
    if (!isRateDate(e.effectiveDate)) {
      if (strict) return `${where}.effectiveDate must be a date (YYYY-MM-DD)`;
      continue;
    }
    const rates = rateMapOf(e.rates, `${where}.rates`, strict);
    if (typeof rates === 'string') return rates;
    if (!Object.keys(rates).length) {
      if (strict) return `${where}.rates must set at least one rate`;
      continue;
    }
    let note: string | undefined;
    if (e.note !== undefined && e.note !== null) {
      if (typeof e.note !== 'string') {
        if (strict) return `${where}.note must be text`;
      } else {
        const trimmed = e.note.trim();
        if (strict && trimmed.length > COST_RATES_MAX_NOTE) return `${where}.note must be at most ${COST_RATES_MAX_NOTE} characters`;
        if (trimmed) note = trimmed.slice(0, COST_RATES_MAX_NOTE);
      }
    }
    out.push({ effectiveDate: e.effectiveDate, rates, ...(note ? { note } : {}) });
    if (out.length >= COST_RATES_MAX_SCHEDULED) break;
  }
  return out.sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0));
}

/**
 * The stored setting (cost_settings 'rates' value or the R2 mirror; JSON text or an object), with
 * anything unknown or invalid dropped. Never throws: unset or unreadable is the built-in defaults.
 */
export function parseCostRatesSetting(raw: unknown): CostRatesSetting {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return emptyCostRatesSetting();
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyCostRatesSetting();
  const v = value as Record<string, unknown>;
  const overrides = rateMapOf(v.overrides, 'overrides', false);
  const scheduled = scheduledOf(v.scheduled, false);
  return {
    overrides: typeof overrides === 'string' ? {} : overrides,
    scheduled: typeof scheduled === 'string' ? [] : scheduled,
    ...(typeof v.updatedAt === 'string' ? { updatedAt: v.updatedAt } : {}),
    ...(typeof v.updatedBy === 'string' || v.updatedBy === null ? { updatedBy: v.updatedBy as string | null } : {}),
    ...(typeof v.updatedByName === 'string' || v.updatedByName === null ? { updatedByName: v.updatedByName as string | null } : {}),
  };
}

/**
 * PUT /api/costs/rates: `{ overrides, scheduled }`, strictly. Every key must be a known rate, every
 * value a finite non-negative number within bounds, every date a real YYYY-MM-DD, at most
 * COST_RATES_MAX_SCHEDULED changes and COST_RATES_MAX_NOTE characters a note. A string says what is wrong.
 */
export function validateCostRatesInput(input: unknown): CostRatesSetting | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Body must be an object with overrides and scheduled';
  const body = input as Record<string, unknown>;
  for (const k of Object.keys(body)) if (k !== 'overrides' && k !== 'scheduled') return `Unknown field ${k.slice(0, 60)}`;
  const overrides = rateMapOf(body.overrides, 'overrides', true);
  if (typeof overrides === 'string') return overrides;
  const scheduled = scheduledOf(body.scheduled, true);
  if (typeof scheduled === 'string') return scheduled;
  return { overrides, scheduled };
}

const dayOf = (dateIso: string) => String(dateIso).slice(0, 10);

/** Every rate on a UTC day (a YYYY-MM-DD or a full ISO time), resolved in the order the header gives. */
export function resolveCostRates(dateIso: string, setting?: CostRatesSetting | null): Record<CostRateKey, number> {
  const day = dayOf(dateIso);
  const out = { ...COST_RATE_BASELINE } as Record<CostRateKey, number>;
  const apply = (rates: Partial<Record<CostRateKey, number>>) => {
    for (const [k, v] of Object.entries(rates) as [CostRateKey, number][]) if (RATE_KEY_SET.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  };
  for (const s of [...DEFAULT_SCHEDULED_RATES].sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : 1))) if (s.effectiveDate <= day) apply(s.rates);
  if (setting) {
    apply(setting.overrides ?? {});
    for (const s of [...(setting.scheduled ?? [])].sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0))) if (s.effectiveDate <= day) apply(s.rates);
  }
  return out;
}

/** CF_METERS with every meter's price as it stands on that day (allowances and units unchanged). */
export function effectiveCfMeters(dateIso: string, setting?: CostRatesSetting | null): Record<CfMeterKey, CfMeter> {
  const rates = resolveCostRates(dateIso, setting);
  return Object.fromEntries(CF_METER_KEYS.map((k) => [k, { ...(CF_METERS[k] as CfMeter), price: rates[k] }])) as Record<CfMeterKey, CfMeter>;
}

/** Containers standard-4 (the media transcoder): 4 vCPU, 12 GiB memory, 20 GB disk per instance-second. */
export const TRANSCODER_INSTANCE = { vcpu: 4, memoryGib: 12, diskGb: 20 } as const;

export interface MediaPrices {
  /** Containers standard-4 per instance-second (CPU billed only while active: an upper bound). */
  containerInstanceSecond: number;
  /** The same, under the name the admin Delivery page uses. */
  containerSecond: number;
  r2GbMonth: number;
  r2ClassAPerMillion: number;
  r2ClassBPerMillion: number;
  r2EgressGb: number;
  /** Per region; the library replicates to `bunnyRegions`. */
  bunnyStorageGbMonthPerRegion: number;
  bunnyRegions: number;
  bunnyEgressGb: number;
  bunnyDeliveryGbLow: number;
  bunnyDeliveryGbHigh: number;
}

/** The media delivery prices (api-videos collector, admin Delivery page) from one rate map. */
export function mediaPricesFromRates(rates: Record<CostRateKey, number>): MediaPrices {
  const instance = TRANSCODER_INSTANCE.vcpu * rates.containers_vcpu_s + TRANSCODER_INSTANCE.memoryGib * rates.containers_memory_gib_s + TRANSCODER_INSTANCE.diskGb * rates.containers_disk_gb_s;
  // R2 Class A/B meters are billed per million, so their rate is already per million
  const perMillion = (k: CfMeterKey) => (rates[k] * 1e6) / CF_METERS[k].unit;
  return {
    containerInstanceSecond: instance,
    containerSecond: instance,
    r2GbMonth: rates.r2_storage_gb,
    r2ClassAPerMillion: perMillion('r2_class_a'),
    r2ClassBPerMillion: perMillion('r2_class_b'),
    r2EgressGb: rates.r2_egress_gb,
    bunnyStorageGbMonthPerRegion: rates.bunny_storage_gb_month,
    bunnyRegions: rates.bunny_regions,
    bunnyEgressGb: rates.bunny_egress_gb,
    bunnyDeliveryGbLow: rates.bunny_delivery_gb_low,
    bunnyDeliveryGbHigh: rates.bunny_delivery_gb_high,
  };
}

/** What GET /api/costs/rates answers (and the dashboard's `rates`). */
export interface CostRatesView {
  setting: CostRatesSetting;
  /** Every rate as it stands on effectiveDate. */
  effective: Record<CostRateKey, number>;
  /** The built-in figure on effectiveDate (baseline and the built-in schedule, no admin change). */
  defaults: Record<CostRateKey, number>;
  effectiveDate: string;
  defaultScheduled: readonly ScheduledRateChange[];
}

export function costRatesView(setting: CostRatesSetting | null | undefined, now: Date = new Date()): CostRatesView {
  const effectiveDate = now.toISOString().slice(0, 10);
  const s = setting ?? emptyCostRatesSetting();
  return { setting: s, effective: resolveCostRates(effectiveDate, s), defaults: resolveCostRates(effectiveDate, null), effectiveDate, defaultScheduled: DEFAULT_SCHEDULED_RATES };
}
