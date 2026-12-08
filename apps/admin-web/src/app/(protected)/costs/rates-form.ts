/**
 * Costs → Settings → Rates (pure): the form state of the admin-managed vendor and Cloudflare rates
 * (packages/shared-types cost-rates.ts), its checks, and the PUT /api/costs/rates body. No React.
 */
import {
  CF_METERS,
  COST_RATE_GROUPS,
  COST_RATE_KEYS,
  COST_RATES_MAX_NOTE,
  COST_RATES_MAX_SCHEDULED,
  costRateGroup,
  isCostRateKey,
  isRateDate,
  type CfMeterKey,
  type CostRateGroup,
  type CostRateKey,
  type CostRatesView,
  type ScheduledRateChange,
} from '@al-ummah/shared-types';
import type { MessageKey } from '@/i18n/translate';

/** What a rate is per, for its label. */
export type RateUnit = 'million' | 'thousand' | 'gbMonth' | 'gb' | 'vcpuSecond' | 'gibSecond' | 'gbSecond' | 'hour' | 'month' | 'regions';

const GB_MONTH = new Set<CostRateKey>(['r2_storage_gb', 'd1_storage_gb', 'kv_storage_gb', 'do_storage_gb', 'do_sql_storage_gb', 'bunny_storage_gb_month']);

export function rateUnit(key: CostRateKey): RateUnit {
  if (key === 'bunny_regions') return 'regions';
  if (key === 'workers_paid_base_usd') return 'month';
  if (GB_MONTH.has(key)) return 'gbMonth';
  if (key === 'containers_vcpu_s') return 'vcpuSecond';
  if (key === 'containers_memory_gib_s') return 'gibSecond';
  if (key === 'containers_disk_gb_s') return 'gbSecond';
  if (key === 'browser_hours') return 'hour';
  if (key.endsWith('_gb') || key.startsWith('bunny_')) return 'gb';
  return CF_METERS[key as CfMeterKey]?.unit === 1000 ? 'thousand' : 'million';
}

/** The rate's name: a Cloudflare meter by the invoice line's name, the rest by their own. */
export const rateNameKey = (key: CostRateKey): MessageKey => (key in CF_METERS ? `costs.cloudflare.meters.${key}` : `costs.rates.keys.${key}`) as MessageKey;

/** The rates of each group, in the order the Costs page lists meters. */
export function ratesByGroup(): { group: CostRateGroup; keys: CostRateKey[] }[] {
  return COST_RATE_GROUPS.map((group) => ({ group, keys: COST_RATE_KEYS.filter((k) => costRateGroup(k) === group) }));
}

/** One scheduled change as the form edits it: one rate per row. */
export interface ScheduledRow {
  effectiveDate: string;
  key: CostRateKey;
  /** Latin digits, as typed. */
  value: string;
  note: string;
}

export interface RatesForm {
  /** Latin text per rate; '' = no override (the built-in price). */
  overrides: Partial<Record<CostRateKey, string>>;
  scheduled: ScheduledRow[];
}

export function ratesFormOf(view: Pick<CostRatesView, 'setting'>): RatesForm {
  const overrides: RatesForm['overrides'] = {};
  for (const [k, v] of Object.entries(view.setting.overrides ?? {})) if (isCostRateKey(k) && typeof v === 'number') overrides[k] = String(v);
  const scheduled: ScheduledRow[] = [];
  for (const s of view.setting.scheduled ?? []) {
    for (const [k, v] of Object.entries(s.rates)) if (isCostRateKey(k) && typeof v === 'number') scheduled.push({ effectiveDate: s.effectiveDate, key: k, value: String(v), note: s.note ?? '' });
  }
  return { overrides, scheduled };
}

export type RatesProblem = { field: string; key: MessageKey; params?: Record<string, string | number> };

function priceOf(key: CostRateKey, text: string): number | null {
  const t = text.trim();
  if (!t || !/^\d*\.?\d+$|^\d+\.$/.test(t)) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return null;
  if (key === 'bunny_regions' && (!Number.isInteger(n) || n < 1 || n > 20)) return null;
  return n <= 10_000 ? n : null;
}

/** The PUT body from the form, or the problems to show (field: `override:<key>` or `scheduled:<i>`). */
export function ratesInputOf(form: RatesForm): { value: { overrides: Partial<Record<CostRateKey, number>>; scheduled: ScheduledRateChange[] } } | { problems: RatesProblem[] } {
  const problems: RatesProblem[] = [];
  const overrides: Partial<Record<CostRateKey, number>> = {};
  for (const [k, text] of Object.entries(form.overrides) as [CostRateKey, string][]) {
    if (!text?.trim()) continue;
    const n = priceOf(k, text);
    if (n === null) problems.push({ field: `override:${k}`, key: k === 'bunny_regions' ? 'costs.rates.invalidRegions' : 'costs.rates.invalidPrice' });
    else overrides[k] = n;
  }
  if (form.scheduled.length > COST_RATES_MAX_SCHEDULED) problems.push({ field: 'scheduled', key: 'costs.rates.tooMany', params: { max: COST_RATES_MAX_SCHEDULED } });
  const scheduled: ScheduledRateChange[] = [];
  form.scheduled.forEach((row, i) => {
    const n = priceOf(row.key, row.value);
    if (!isRateDate(row.effectiveDate)) problems.push({ field: `scheduled:${i}`, key: 'costs.rates.invalidDate' });
    else if (n === null) problems.push({ field: `scheduled:${i}`, key: row.key === 'bunny_regions' ? 'costs.rates.invalidRegions' : 'costs.rates.invalidPrice' });
    else if (row.note.trim().length > COST_RATES_MAX_NOTE) problems.push({ field: `scheduled:${i}`, key: 'costs.rates.noteTooLong', params: { max: COST_RATES_MAX_NOTE } });
    else scheduled.push({ effectiveDate: row.effectiveDate, rates: { [row.key]: n }, ...(row.note.trim() ? { note: row.note.trim() } : {}) });
  });
  if (problems.length) return { problems };
  scheduled.sort((a, b) => (a.effectiveDate < b.effectiveDate ? -1 : a.effectiveDate > b.effectiveDate ? 1 : 0));
  return { value: { overrides, scheduled } };
}
