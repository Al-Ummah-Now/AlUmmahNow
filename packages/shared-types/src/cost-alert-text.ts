/**
 * Free allowance alerts in words. admin-api writes them (Errors page item in English, email in the
 * reader's language) and admin-web reads the stored English back to show it in the page's language,
 * so the writer and the reader of each text sit here side by side.
 */
import type { CfMeterKey } from './cost-billing';
import { formatInteger, formatMoney, formatNumber, formatPercent, formatUnit, isArabicLocale, type FormatLocale } from './locale-format';

/** Cloudflare invoice lines (CF_METERS), as the Costs page names them. */
export const CF_METER_NAMES: Record<'en' | 'ar', Record<CfMeterKey, string>> = {
  en: {
    workers_requests: 'Workers requests', workers_cpu_ms: 'Workers CPU time', logs_events: 'Workers Logs events', logpush_requests: 'Logpush-enabled requests',
    d1_rows_read: 'D1 rows read', d1_rows_written: 'D1 rows written', d1_storage_gb: 'D1 storage',
    r2_class_a: 'R2 Class A operations', r2_class_b: 'R2 Class B operations', r2_storage_gb: 'R2 storage',
    kv_reads: 'KV reads', kv_writes: 'KV writes', kv_deletes: 'KV deletes', kv_lists: 'KV lists', kv_storage_gb: 'KV storage',
    queues_operations: 'Queues operations',
    do_requests: 'Durable Objects requests', do_gb_seconds: 'Durable Objects duration', do_storage_reads: 'Durable Objects storage reads', do_storage_writes: 'Durable Objects storage writes',
    do_storage_deletes: 'Durable Objects storage deletes', do_rows_read: 'Durable Objects rows read', do_rows_written: 'Durable Objects rows written', do_storage_gb: 'Durable Objects storage', do_sql_storage_gb: 'Durable Objects SQL storage',
    containers_vcpu_s: 'Containers CPU', containers_memory_gib_s: 'Containers memory', containers_disk_gb_s: 'Containers disk',
    containers_egress_na_eu_gb: 'Containers egress, North America and Europe', containers_egress_oc_kr_tw_gb: 'Containers egress, Oceania, Korea and Taiwan', containers_egress_other_gb: 'Containers egress, everywhere else',
    workers_ai_neurons: 'Workers AI Neurons',
    browser_hours: 'Browser Run', analytics_engine_writes: 'Analytics Engine writes', images_transformations: 'Images transformations', artifacts_operations: 'Artifacts operations',
  },
  ar: {
    workers_requests: 'طلبات Workers', workers_cpu_ms: 'وقت معالج Workers', logs_events: 'أحداث Workers Logs', logpush_requests: 'الطلبات المفعَّل لها Logpush',
    d1_rows_read: 'صفوف D1 المقروءة', d1_rows_written: 'صفوف D1 المكتوبة', d1_storage_gb: 'تخزين D1',
    r2_class_a: 'عمليات R2 من الفئة A', r2_class_b: 'عمليات R2 من الفئة B', r2_storage_gb: 'تخزين R2',
    kv_reads: 'قراءات KV', kv_writes: 'كتابات KV', kv_deletes: 'حذف KV', kv_lists: 'سرد KV', kv_storage_gb: 'تخزين KV',
    queues_operations: 'عمليات الطوابير',
    do_requests: 'طلبات Durable Objects', do_gb_seconds: 'مدة Durable Objects', do_storage_reads: 'قراءات تخزين Durable Objects', do_storage_writes: 'كتابات تخزين Durable Objects',
    do_storage_deletes: 'حذف تخزين Durable Objects', do_rows_read: 'صفوف Durable Objects المقروءة', do_rows_written: 'صفوف Durable Objects المكتوبة', do_storage_gb: 'تخزين Durable Objects', do_sql_storage_gb: 'تخزين SQL في Durable Objects',
    containers_vcpu_s: 'معالج الحاويات', containers_memory_gib_s: 'ذاكرة الحاويات', containers_disk_gb_s: 'قرص الحاويات',
    containers_egress_na_eu_gb: 'بيانات الحاويات الصادرة، أمريكا الشمالية وأوروبا', containers_egress_oc_kr_tw_gb: 'بيانات الحاويات الصادرة، أوقيانوسيا وكوريا وتايوان', containers_egress_other_gb: 'بيانات الحاويات الصادرة، بقية المناطق',
    workers_ai_neurons: 'وحدات Neurons في Workers AI',
    browser_hours: 'Browser Run', analytics_engine_writes: 'كتابات Analytics Engine', images_transformations: 'تحويلات Images', artifacts_operations: 'عمليات Artifacts',
  },
};

/** A meter's amount for people: rounded, grouped (never in Arabic) and with its unit; operations are a plain count. */
export function formatMeterAmount(locale: FormatLocale, key: CfMeterKey, value: number): string {
  const word = (en: string, ar: string) => `${formatNumber(locale, value, { maximumFractionDigits: 1 })}\u00a0${isArabicLocale(locale) ? ar : en}`;
  if (key === 'workers_cpu_ms') return `${formatInteger(locale, value)}\u00a0${isArabicLocale(locale) ? 'مللي\u00a0ثانية' : 'ms'}`;
  if (key.endsWith('_storage_gb')) return word('GB-month', 'غيغابايت‑شهر');
  if (key.startsWith('containers_egress_')) return word('GB', 'غيغابايت');
  if (key === 'containers_memory_gib_s') return word('GiB-s', 'جيبيبايت‑ثانية');
  if (key === 'containers_disk_gb_s' || key === 'do_gb_seconds') return word('GB-s', 'غيغابايت‑ثانية');
  if (key === 'containers_vcpu_s') return formatUnit(locale, Math.round(value), 'second');
  if (key === 'browser_hours') return formatUnit(locale, value, 'hour');
  return formatInteger(locale, value);
}

/** Why an allowance alert is open: that much is really used, or the period's pace is set to pass the allowance. */
export type AllowanceAlertBasis = 'use' | 'projection';

export interface AllowanceAlertFacts {
  basis: AllowanceAlertBasis;
  meter: CfMeterKey;
  used: number;
  included: number;
  /** First day of the billing period, YYYY-MM-DD. */
  period: string;
  /** What the period is projected to bill; null while too little of it has passed to say. */
  projectedCost: number | null;
  /** Whose usage it is, in English ("whole account"). */
  scope: string;
}

/** The Errors page title (English, as stored). A projection never reads as a share used. */
export function allowanceAlertTitle(a: Pick<AllowanceAlertFacts, 'basis' | 'meter' | 'used' | 'included'>): string {
  const name = CF_METER_NAMES.en[a.meter];
  return a.basis === 'projection' ? `Free allowance projected to run out: ${name}` : `Free allowance ${formatPercent('en', Math.floor((a.used / a.included) * 100) / 100)} used: ${name}`;
}

/** The Errors page reason (English, as stored). */
export function allowanceAlertMessage(a: AllowanceAlertFacts): string {
  const amount = (v: number) => formatMeterAmount('en', a.meter, v).replace(/\u00a0/g, ' ');
  const cost = a.projectedCost === null ? 'Too early in the period to project a cost' : `Projected to bill ${formatMoney('en', a.projectedCost)} by the end of the period`;
  return `${CF_METER_NAMES.en[a.meter]}: ${amount(a.used)} of the included ${amount(a.included)} used since ${a.period} (${a.scope}). ${cost}`;
}

const meterOf = (name: string): CfMeterKey | null => (Object.keys(CF_METER_NAMES.en) as CfMeterKey[]).find((k) => CF_METER_NAMES.en[k] === name) ?? null;
const numberIn = (text: string) => Number(text.replace(/,/g, ''));

/** A stored title read back; null when it is not an allowance alert's. */
export function parseAllowanceAlertTitle(title: string): { basis: AllowanceAlertBasis; meter: CfMeterKey; share: number | null } | null {
  const m = title.match(/^Free allowance (?:(\d+)% used|projected to run out): (.+)$/);
  const meter = m && meterOf(m[2]!);
  if (!m || !meter) return null;
  return m[1] === undefined ? { basis: 'projection', meter, share: null } : { basis: 'use', meter, share: Number(m[1]) / 100 };
}

/** A stored reason read back; null when it is not an allowance alert's. */
export function parseAllowanceAlertMessage(message: string): Pick<AllowanceAlertFacts, 'meter' | 'used' | 'included' | 'period' | 'projectedCost'> | null {
  // No two neighbouring parts can match the same character, so a long odd text is refused in one pass
  const m = message.match(/^([^:]+): (\d[\d,.]*)(?: [A-Za-z-]+)? of the included (\d[\d,.]*)(?: [A-Za-z-]+)? used since (\d{4}-\d{2}-\d{2}) \([^)]*\)\. (?:Projected to bill \$(\d[\d,.]*) by|Too early )/);
  const meter = m && meterOf(m[1]!);
  if (!m || !meter) return null;
  return { meter, used: numberIn(m[2]!), included: numberIn(m[3]!), period: m[4]!, projectedCost: m[5] === undefined ? null : numberIn(m[5]) };
}
