/**
 * The Costs ledger (COSTS-ACCURACY, owner 2026-12-06): every vendor and product line with its month
 * to date, today, a per-day series and the projection, each figure labelled with where it came
 * from, the plan the account is on, every meter against its allowance, and "No access" when a
 * credential is missing or refused, never a silent $0.
 *
 *   measured   the provider's own figures (Cloudflare GraphQL, Bunny billing, Resend emails)
 *   final      measured, and the provider's day (a closed UTC day collected after it closed) or
 *              billing period is closed: it will not change any more
 *   estimate   our own records at list price (ai_usage_daily for Workers AI and DeepL)
 *   no_access  nothing could be read: the credential is missing, refused or for another account
 *
 * The collector (apps/cost-monitor) records per source and day what it could read in
 * cost_source_days; admin-api (lib/costLedger.ts) builds the ledger; admin-web shows it.
 */
import type { CfMeterKey } from './cost-billing';
import { COST_RATE_BASELINE } from './cost-rates.ts';

// ---------------------------------------------------------------------------------------------
// Accounts (the Cloudflare account moved on 2026-12-05)
// ---------------------------------------------------------------------------------------------

export const CF_ACCOUNTS = {
  /** Where everything runs since the move. */
  current: 'a07e4399d69a72b0953f1c71eee97359',
  /** The account before the move (scripts/cf-move/id-maps sourceAccount). */
  old: '0e4b6e7f9faf280c3c9bf95995edc64f',
} as const;

/** The first UTC day served from the current account; days before it ran on the old one. */
export const CF_ACCOUNT_MOVE_DAY = '2026-12-05';

export type CfAccountRole = keyof typeof CF_ACCOUNTS;

/** Which account a UTC day's usage ran on. */
export const cfAccountOfDay = (day: string): CfAccountRole => (day < CF_ACCOUNT_MOVE_DAY ? 'old' : 'current');

/** An account id with its middle hidden, as Connections shows it (0e4b6e7f…edc64f). */
export const shortAccountId = (id: string) => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id);

// ---------------------------------------------------------------------------------------------
// Provenance and what the collector could read
// ---------------------------------------------------------------------------------------------

export const COST_PROVENANCES = ['final', 'measured', 'estimate', 'no_access'] as const;
export type CostProvenance = (typeof COST_PROVENANCES)[number];

/**
 * The weakest of several provenances (a total is only as sure as its least sure part): no access
 * beats estimate beats measured beats final.
 */
export function weakestProvenance(list: readonly CostProvenance[]): CostProvenance {
  let worst: CostProvenance = 'final';
  for (const p of list) if (COST_PROVENANCES.indexOf(p) > COST_PROVENANCES.indexOf(worst)) worst = p;
  return list.length ? worst : 'measured';
}

/** What the collector reads, one state per source, account and UTC day (cost_source_days). */
export const COST_SOURCES = ['cloudflare_ops', 'containers', 'workers_ai', 'bunny', 'resend', 'deepl'] as const;
export type CostSource = (typeof COST_SOURCES)[number];

export const COST_SOURCE_STATES = ['measured', 'final', 'no_access'] as const;
export type CostSourceState = (typeof COST_SOURCE_STATES)[number];

/** Credentials a source can need: the Costs page's connections, the release token and the old account's token. */
export const COST_ACCESS_CREDENTIALS = ['cloudflare', 'cloudflare_old', 'bunny', 'resend', 'deepl'] as const;
export type CostAccessCredential = (typeof COST_ACCESS_CREDENTIALS)[number];

/** Why a source could not be read (or 'ok'). */
export const COST_ACCESS_REASONS = ['ok', 'no_token', 'invalid', 'wrong_account', 'missing_permission'] as const;
export type CostAccessReason = (typeof COST_ACCESS_REASONS)[number];

/** The Cloudflare permissions the collector needs, by the names the token editor shows. */
export const CF_PERMISSIONS = {
  analytics: 'Account Analytics Read',
  containers: 'Containers Read',
  billing: 'Billing Read',
  workers: 'Workers Scripts Read',
  d1: 'D1 Read',
  kv: 'Workers KV Storage Read',
  r2: 'Workers R2 Storage Read',
  queues: 'Queues Read',
} as const;
export type CfPermission = keyof typeof CF_PERMISSIONS;

/** One row of cost_source_days. */
export interface CostSourceDayRow {
  source: CostSource;
  account_id: string;
  day: string;
  state: CostSourceState;
  credential: CostAccessCredential | null;
  reason: CostAccessReason | null;
  permission: CfPermission | null;
  detail: string | null;
  updated_at: string;
}

/** The access notice of a line: which credential, which permission, and since when. */
export interface CostAccess {
  reason: CostAccessReason;
  credential: CostAccessCredential | null;
  permission: CfPermission | null;
  /** Days of the month it covers (no access on these days). */
  days: string[];
  /** The account the refused credential was asked about. */
  accountId: string | null;
  at: string | null;
  /**
   * The credential was set, or tested and passed, at this time, after these days were last tried:
   * the collector reads them again (a queued re-read, else the next hourly pass). Absent while the
   * notice is still true as it stands, and for days nothing re-reads (Bunny, Resend, DeepL).
   */
  readingAgainSince?: string | null;
}

/**
 * Reads a refusal into a reason and the missing permission: 401 is a dead or wrong key, 403 a key
 * without the permission, Cloudflare's GraphQL "not authorized for that account" (or an empty
 * accounts list) a token for another account.
 */
export function accessOfRefusal(status: number | null, message: string, permission: CfPermission | null): { reason: CostAccessReason; permission: CfPermission | null } {
  const m = message.toLowerCase();
  // Plain substring checks, no backtracking (an attacker-shaped message cannot make this slow)
  const notThere = m.includes('not found') || m.includes('not authorized') || m.includes('not authorised');
  if ((m.includes('account') && notThere) || m.includes('no such account') || m.includes('empty accounts') || m.includes('wrong account')) return { reason: 'wrong_account', permission: null };
  if (status === 401 || /invalid (api )?token|authentication/.test(m)) return { reason: 'invalid', permission: null };
  return { reason: 'missing_permission', permission };
}

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

/** Paid plans the costs depend on. Containers need Workers Paid; R2 bills past its free tier on any plan. */
export const COST_PLAN_KEYS = ['workers_paid', 'r2_paid'] as const;
export type CostPlanKey = (typeof COST_PLAN_KEYS)[number];

export interface CostPlanState {
  /** null: not known (no Billing Read and no admin setting). */
  on: boolean | null;
  source: 'api' | 'admin' | 'unknown';
  /** Who set it and when (admin), or when the collector read it (api). */
  by: string | null;
  byName: string | null;
  at: string | null;
}

/** cost_settings 'plans' (set by a super admin, audited) and 'plans_detected' (the collector). */
export type CostPlansSetting = Partial<Record<CostPlanKey, { on: boolean; by: string; byName: string | null; at: string }>>;
export interface CostPlansDetected {
  access: 'ok' | 'no_billing_read' | 'unavailable';
  at: string;
  /** Rate plan ids the subscriptions listing returned (ids only, never prices or payment details). */
  ratePlans: string[];
  plans: Partial<Record<CostPlanKey, boolean>>;
}

/**
 * The plans in the account's subscriptions (GET /accounts/{id}/subscriptions, Billing Read): the
 * Workers Paid subscription ("workers_paid" and bundles that include it) and R2's paid subscription.
 */
export function plansOfRatePlans(ids: readonly string[]): Partial<Record<CostPlanKey, boolean>> {
  const low = ids.map((i) => i.toLowerCase());
  return {
    workers_paid: low.some((i) => /workers?[_ -]?(paid|bundled|standard|unbound)|^paid_workers|workers_platform_paid/.test(i)),
    r2_paid: low.some((i) => /^r2([_ -]|$)|r2_paid|r2_storage/.test(i)),
  };
}

/**
 * What the page uses for a plan: the admin's setting wins (they know the contract), else what the
 * API says, else unknown. Workers Paid unknown is treated as paid only when there is paid usage
 * (Containers run only on Workers Paid), so a lost Billing Read does not zero the bill.
 */
export function resolvePlan(key: CostPlanKey, setting: CostPlansSetting, detected: CostPlansDetected | null): CostPlanState {
  const s = setting[key];
  if (s) return { on: s.on, source: 'admin', by: s.by, byName: s.byName, at: s.at };
  const d = detected?.access === 'ok' ? detected.plans[key] : undefined;
  if (typeof d === 'boolean') return { on: d, source: 'api', by: null, byName: null, at: detected!.at };
  return { on: null, source: 'unknown', by: null, byName: null, at: null };
}

/** The Workers Paid subscription, USD a month: the built-in rate (admins change it in Costs → Settings → Rates, workers_paid_base_usd). */
export const WORKERS_PAID_USD = COST_RATE_BASELINE.workers_paid_base_usd;

/**
 * The Workers Free plan's allowances (Cloudflare pricing pages, 2026-12): per UTC day, and the
 * storage totals. Past them the operation fails, nothing is billed. R2's free tier is the same on
 * every plan (its own pay-as-you-go), and Workers AI's 10,000 Neurons a day is the same on both.
 */
export const CF_FREE_DAILY: Partial<Record<CfMeterKey, number>> = {
  workers_requests: 100_000,
  kv_reads: 100_000,
  kv_writes: 1000,
  kv_deletes: 1000,
  kv_lists: 1000,
  d1_rows_read: 5e6,
  d1_rows_written: 100_000,
  queues_operations: 10_000,
  do_requests: 100_000,
  do_gb_seconds: 13_000,
  do_rows_read: 5e6,
  do_rows_written: 100_000,
  workers_ai_neurons: 10_000,
};
export const CF_FREE_TOTAL: Partial<Record<CfMeterKey, number>> = { d1_storage_gb: 5, kv_storage_gb: 1, do_sql_storage_gb: 5 };
/** Meters that bill on any plan (R2 pay as you go; Workers AI past the daily allowance needs Workers Paid). */
export const CF_ANY_PLAN_METERS: readonly CfMeterKey[] = ['r2_class_a', 'r2_class_b', 'r2_storage_gb'];

// ---------------------------------------------------------------------------------------------
// The ledger the page reads (admin-api lib/costLedger.ts)
// ---------------------------------------------------------------------------------------------

export const COST_VENDORS = ['cloudflare', 'bunny', 'deepl', 'resend', 'fixed'] as const;
export type CostVendor = (typeof COST_VENDORS)[number];

/** Cloudflare's products as the filter lists them; 'plan' is the Workers Paid fee. */
export const CF_LEDGER_PRODUCTS = ['workers', 'd1', 'kv', 'r2', 'queues', 'durable_objects', 'containers', 'workers_ai', 'plan'] as const;
export type CfLedgerProduct = (typeof CF_LEDGER_PRODUCTS)[number];

export type CostLineId = CfLedgerProduct | 'bunny' | 'deepl' | 'resend' | 'fixed';

/** One UTC day of a line. */
export interface CostLedgerDay {
  day: string;
  usd: number;
  provenance: CostProvenance;
  /** The day is closed and its data final; false = "so far" (today, or not yet collected after it closed). */
  complete: boolean;
  /** Our own estimate for the day, kept beside a measured figure ("estimate was X, actual Y"). */
  estimateUsd?: number;
}

/** One meter's usage against its allowance, the month so far (and today for a per-day allowance). */
export interface CostMeterQuota {
  key: string;
  /** Unit for the shared formatter: count, ms, gb, gb_month, gb_s, gib_s, vcpu_s, neurons, emails, chars, usd. */
  unit: 'count' | 'ms' | 'gb' | 'gb_month' | 'gb_s' | 'gib_s' | 'vcpu_s' | 'neurons' | 'emails' | 'chars';
  used: number;
  /** null: no allowance (pay per use from the first unit). */
  included: number | null;
  period: 'day' | 'month' | 'total';
  remaining: number | null;
  overage: number;
  /** Today's usage and the day's allowance, for a per-day allowance. */
  today?: { used: number; included: number; remaining: number; overage: number };
  provenance: CostProvenance;
  /** Usage of the whole account (other projects on it included), when the source is account-wide. */
  account?: boolean;
}

export interface CostLedgerLine {
  id: CostLineId;
  vendor: CostVendor;
  mtd: number;
  today: number;
  projected: number;
  /** The weakest provenance of the month's days. */
  provenance: CostProvenance;
  todayProvenance: CostProvenance;
  /** Every UTC day of the month up to today. */
  days: CostLedgerDay[];
  meters: CostMeterQuota[];
  access: CostAccess[];
  /** The month's own estimate where measured days replaced it (Workers AI), for "estimate was X". */
  estimateMtd?: number;
  /** Containers: the month's billed cost per production upload transcoded and per hour of media (media_jobs ready this month). */
  perUse?: CostPerUse;
  /** Where the figures come from, as a key the page translates. */
  source: string;
}

export interface CostLedger {
  month: string;
  today: string;
  /** Lines by id; vendor totals and the overall total are sums of these. */
  lines: CostLedgerLine[];
  plans: Record<CostPlanKey, CostPlanState> & { detectedAccess: CostPlansDetected['access'] | 'unknown'; ratePlans: string[] };
  /** One-time bursts the projection leaves out (a day more than 3× every other day of the last 7), newest first. */
  bursts: CostBurst[];
}

/** What the transcoder cost per use this month: billed month to date over the uploads it finished. */
export interface CostPerUse {
  uploads: number;
  mediaHours: number;
  /** null with no upload finished this month. */
  perUpload: number | null;
  perMediaHour: number | null;
}

/** A day the month-end projection does not carry forward, and why it was that big. */
export interface CostBurst {
  day: string;
  /** What the burst lines cost that day. */
  usd: number;
  /** Their usual day (the mean of the other days), for "about N× a usual day". */
  usualUsd: number;
  lines: CostLineId[];
  /** Videos bulk imported that day (import items with their import.attach job): the usual cause. */
  imports: number;
}

/** The lines a filter keeps: every line, one vendor's, or one Cloudflare product. */
export function ledgerLinesFor<T extends Pick<CostLedgerLine, 'id' | 'vendor'>>(lines: readonly T[], vendor: CostVendor | null, product: CfLedgerProduct | null): T[] {
  if (product) return lines.filter((l) => l.vendor === 'cloudflare' && l.id === product);
  if (vendor) return lines.filter((l) => l.vendor === vendor);
  return [...lines];
}

/** Sums lines into one (the overall total, a vendor's total): per day, weakest provenance, a day complete only when every part is. */
export function sumLedgerLines(lines: readonly CostLedgerLine[], days: readonly string[]): Pick<CostLedgerLine, 'mtd' | 'today' | 'projected' | 'provenance' | 'todayProvenance' | 'days'> {
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const out: CostLedgerDay[] = days.map((day) => {
    const parts = lines.map((l) => l.days.find((d) => d.day === day)).filter((d): d is CostLedgerDay => !!d);
    return { day, usd: r2(parts.reduce((s, d) => s + d.usd, 0)), provenance: weakestProvenance(parts.map((d) => d.provenance)), complete: parts.length > 0 && parts.every((d) => d.complete) };
  });
  return {
    mtd: r2(lines.reduce((s, l) => s + l.mtd, 0)),
    today: r2(lines.reduce((s, l) => s + l.today, 0)),
    projected: r2(lines.reduce((s, l) => s + l.projected, 0)),
    provenance: weakestProvenance(lines.map((l) => l.provenance)),
    todayProvenance: weakestProvenance(lines.map((l) => l.todayProvenance)),
    days: out,
  };
}

/** Parses the Costs filter from the URL (?vendor=cloudflare&product=workers_ai); unknown values read as "all". */
export function parseCostFilter(params: { vendor?: string | string[] | null; product?: string | string[] | null }): { vendor: CostVendor | null; product: CfLedgerProduct | null } {
  const one = (v: string | string[] | null | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
  const v = one(params.vendor);
  const p = one(params.product);
  const vendor = (COST_VENDORS as readonly string[]).includes(v) ? (v as CostVendor) : null;
  const product = vendor === 'cloudflare' && (CF_LEDGER_PRODUCTS as readonly string[]).includes(p) ? (p as CfLedgerProduct) : null;
  return { vendor, product };
}

/** The query string of a filter ('' for all), in a fixed order so links compare equal. */
export function costFilterQuery(vendor: CostVendor | null, product: CfLedgerProduct | null = null): string {
  if (!vendor) return '';
  return product && vendor === 'cloudflare' ? `?vendor=cloudflare&product=${product}` : `?vendor=${vendor}`;
}
