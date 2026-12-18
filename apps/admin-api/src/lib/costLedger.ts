/**
 * The Costs ledger (COSTS-ACCURACY, owner 2026-12-06): every vendor and Cloudflare product with its
 * month to date, today, a per-day series and the projection, each figure labelled measured, final
 * or estimate, the plans the account is on, every meter against its allowance, and "No access"
 * wherever a credential is missing or refused (packages/shared-types cost-ledger.ts).
 *
 * Cloudflare products are billed per UTC day as the invoice bills the month: the day's figure is
 * the month's bill through that day less the bill through the day before (whole units after the
 * account's allowance, cost-billing.ts), so a product's days add up to its month to date to the
 * cent. Without Workers Paid nothing is billed but R2 (its own pay as you go): Workers, D1, KV,
 * Queues and Durable Objects stop at the free plan's daily limits instead.
 *
 * Workers AI is measured from Cloudflare (cf_ai_usage_daily, @cf/ models only, the whole account)
 * on the days the collector read it; on other days it is our own estimate (REPORTS_DB
 * ai_usage_daily without DeepL), and the estimate is kept beside the measured figure. DeepL, which
 * ai_usage_daily also records, is a vendor of its own.
 */
import {
  billLine,
  billMonth,
  centsByDay,
  dayElapsed,
  fixedCostsDay,
  resolvePlan,
  RESEND_PLANS,
  sumLedgerLines,
  weakestProvenance,
  WORKERS_PAID_USD,
  CF_ANY_PLAN_METERS,
  CF_FREE_DAILY,
  CF_FREE_TOTAL,
  CF_METERS,
  CF_PRODUCT_METERS,
  COST_PLAN_KEYS,
  type CfLedgerProduct,
  type CfMeter,
  type CfMeterKey,
  type CostAccess,
  type CostBurst,
  type CostPerUse,
  type CostLedger,
  type CostLedgerDay,
  type CostLedgerLine,
  type CostLineId,
  type CostMeterQuota,
  type CostPlanKey,
  type CostPlansDetected,
  type CostPlansSetting,
  type CostPlanState,
  type CostProvenance,
  type CostSource,
  type CostSourceDayRow,
  type CostVendor,
  type FixedCost,
  type ResendPlan,
  type CostAccessCredential,
  REREAD_SOURCES,
} from '@al-ummah/shared-types';
import { aiNeuronsOf, STORAGE_METERS, type AiNeuronDays, type CloudflareBilled, type MeterUsage } from './cfBilling';
import { logger } from './logger';
import { burstIndex, steadyMean } from './steady';
import type { D1Database } from './types';

const r2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const DAY = 86_400_000;

async function rows<T>(db: D1Database | undefined, sql: string, ...binds: unknown[]): Promise<T[]> {
  if (!db) return [];
  try {
    return (await db.prepare(sql).bind(...binds).all<T>()).results ?? [];
  } catch (error) {
    logger.warn('[CostLedger] Source unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Workers AI and DeepL
// ---------------------------------------------------------------------------------------------

export interface DeeplDay {
  day: string;
  usd: number;
  chars: number;
}

/** DeepL per day from our records (ai_usage_daily 'deepl-pro': characters as input tokens, at the list price). */
export async function loadDeeplDays(reportsDb: D1Database | undefined, since: string): Promise<DeeplDay[]> {
  const list = await rows<{ day: string; usd: number | null; chars: number | null }>(
    reportsDb,
    "SELECT day, SUM(usd) AS usd, SUM(input_tokens) AS chars FROM ai_usage_daily WHERE day >= ? AND model = 'deepl-pro' GROUP BY day",
    since,
  );
  return list.map((r) => ({ day: r.day, usd: num(r.usd), chars: num(r.chars) }));
}

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

export interface PlansLoaded {
  setting: CostPlansSetting;
  detected: CostPlansDetected | null;
  plans: Record<CostPlanKey, CostPlanState>;
  /** Workers Paid as the bill uses it: unknown counts as paid (a lost Billing Read must not zero the bill). */
  workersPaid: boolean;
}

const parse = <T>(v: string | null | undefined): T | null => {
  try {
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
};

export function plansOf(setting: CostPlansSetting, detected: CostPlansDetected | null): PlansLoaded {
  const plans = Object.fromEntries(COST_PLAN_KEYS.map((k) => [k, resolvePlan(k, setting, detected)])) as Record<CostPlanKey, CostPlanState>;
  return { setting, detected, plans, workersPaid: plans.workers_paid.on !== false };
}

/** cost_settings 'plans' (a super admin's) and 'plans_detected' (the collector's subscriptions read). */
export async function loadPlans(db: D1Database | undefined): Promise<PlansLoaded> {
  const list = await rows<{ key: string; value: string }>(db, "SELECT key, value FROM cost_settings WHERE key IN ('plans', 'plans_detected')");
  const of = (k: string) => list.find((r) => r.key === k)?.value;
  return plansOf(parse<CostPlansSetting>(of('plans')) ?? {}, parse<CostPlansDetected>(of('plans_detected')));
}

/** Whether a meter is billed on this plan: everything on Workers Paid, only R2 without it. */
export const chargeable = (key: CfMeterKey, workersPaid: boolean) => workersPaid || CF_ANY_PLAN_METERS.includes(key);

/** A bill's cost over some meters, the ones the plan bills. */
export function planCost(bill: { lines: { key: CfMeterKey; cost: number }[] }, keys: readonly CfMeterKey[], workersPaid: boolean): number {
  return r2(bill.lines.filter((l) => keys.includes(l.key) && chargeable(l.key, workersPaid)).reduce((s, l) => s + l.cost, 0));
}

/** The plan's fee so far this month and for the whole month (0 without Workers Paid). */
export function planFee(now: Date, workersPaid: boolean, feeUsd: number = WORKERS_PAID_USD): { mtd: number; projected: number } {
  if (!workersPaid) return { mtd: 0, projected: 0 };
  const dim = daysInMonthOf(now);
  const elapsed = now.getUTCDate() - 1 + (now.getTime() - Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`)) / DAY;
  return { mtd: r2((feeUsd * elapsed) / dim), projected: feeUsd };
}

/** Saves the admin's plan settings (null clears one: the collector's reading then counts). */
export function mergePlansSetting(current: CostPlansSetting, input: unknown, actor: { id: string; name: string | null }, now: Date): CostPlansSetting | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'Body must be an object of plans';
  const next: CostPlansSetting = { ...current };
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body);
  if (!keys.length) return `Set at least one of ${COST_PLAN_KEYS.join(', ')}`;
  for (const k of keys) {
    if (!(COST_PLAN_KEYS as readonly string[]).includes(k)) return `Unknown plan ${k.slice(0, 40)}: use ${COST_PLAN_KEYS.join(', ')}`;
    const v = body[k];
    if (v === null) delete next[k as CostPlanKey];
    else if (typeof v === 'boolean') next[k as CostPlanKey] = { on: v, by: actor.id, byName: actor.name, at: now.toISOString() };
    else return `${k} must be true, false or null`;
  }
  return next;
}

// ---------------------------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------------------------

function daysInMonthOf(now: Date): number {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
}

function monthDays(now: Date): string[] {
  const out: string[] = [];
  const today = now.toISOString().slice(0, 10);
  for (let t = Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`); t <= Date.parse(`${today}T00:00:00Z`); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export interface LedgerInput {
  now: Date;
  /** How far today's Cloudflare data reaches (storage accrues by time). */
  coveredUntil: Date;
  /** Per-day meter usage (cfBilling loadMeterDays), Workers AI as aiNeuronsOf. */
  meterDays: Map<string, MeterUsage>;
  billed: CloudflareBilled;
  ai: AiNeuronDays;
  deepl: DeeplDay[];
  productDays: { day: string; product: string; quantity: number | null; cost: number }[];
  fixedItems: Pick<FixedCost, 'amountUsd' | 'period' | 'startDate' | 'endDate'>[];
  sourceDays: CostSourceDayRow[];
  /**
   * When each credential was last set or passed a test (loadCredentialsOk): a no-access notice tried
   * before that is being read again (`readingAgainSince`), not "none is set" any more.
   */
  credentialsOk?: Partial<Record<CostAccessCredential, string>>;
  plans: PlansLoaded;
  resendPlan: ResendPlan;
  /** Videos bulk imported per day (loadImportsByDay), the reason a burst gives. */
  importsByDay?: Map<string, number>;
  /** Uploads the transcoder finished this month (loadTranscodes), for the Containers line's cost per use. */
  transcodes?: { uploads: number; mediaHours: number };
  /** The meters at the admin-managed rates (cost-rates.ts effectiveCfMeters); built-in prices when absent. */
  meters?: Record<CfMeterKey, CfMeter>;
  /** The Workers Paid fee, USD a month, at the admin-managed rate; WORKERS_PAID_USD when absent. */
  planUsd?: number;
}

/** Cloudflare's products by the sources that measure them. */
const SOURCE_OF: Record<CfLedgerProduct, CostSource | null> = {
  workers: 'cloudflare_ops',
  d1: 'cloudflare_ops',
  kv: 'cloudflare_ops',
  r2: 'cloudflare_ops',
  queues: 'cloudflare_ops',
  durable_objects: 'cloudflare_ops',
  containers: 'containers',
  workers_ai: 'workers_ai',
  plan: null,
};

const UNIT_OF = (key: CfMeterKey): CostMeterQuota['unit'] => {
  if (STORAGE_METERS.includes(key) || key.includes('egress')) return 'gb';
  if (key === 'workers_cpu_ms') return 'ms';
  if (key === 'do_gb_seconds' || key === 'containers_disk_gb_s') return 'gb_s';
  if (key === 'containers_memory_gib_s') return 'gib_s';
  if (key === 'containers_vcpu_s') return 'vcpu_s';
  if (key === 'workers_ai_neurons') return 'neurons';
  return 'count';
};

/** Provenance of one source's day from cost_source_days; `fallback` when the collector wrote nothing for it. */
function dayState(byDay: Map<string, CostSourceDayRow[]>, source: CostSource, day: string): CostSourceDayRow['state'] | null {
  const list = byDay.get(`${source}|${day}`);
  if (!list?.length) return null;
  // Several accounts on one day: the least sure wins
  if (list.some((r) => r.state === 'no_access')) return 'no_access';
  return list.every((r) => r.state === 'final') ? 'final' : 'measured';
}

function provOfState(state: CostSourceDayRow['state'] | null, fallback: CostProvenance, estimateWhenRefused: boolean): CostProvenance {
  if (state === 'final') return 'final';
  if (state === 'measured') return 'measured';
  if (state === 'no_access') return estimateWhenRefused ? 'estimate' : 'no_access';
  return fallback;
}

/**
 * The access notices of some sources this month: one per credential, reason and permission, with its
 * days. A notice whose credential was set or passed a test after its days were last tried says so
 * (`readingAgainSince`) for the sources the collector reads again (REREAD_SOURCES: the closed-day
 * pass admin-api queues, else the hourly pass), so the page stops saying "none is set" for a key
 * that is set. cost-monitor accuracy.ts daysToRetry picks the same days.
 */
function accessOf(sourceDays: CostSourceDayRow[], sources: CostSource[], month: string, read: (day: string) => boolean = () => false, credentialsOk: Partial<Record<CostAccessCredential, string>> = {}): CostAccess[] {
  const groups = new Map<string, CostAccess>();
  for (const r of sourceDays) {
    // A day whose figures were collected before the refusal (copied with the account move, or an earlier run) is not missing
    if (r.state !== 'no_access' || !sources.includes(r.source) || !r.day.startsWith(month) || read(r.day)) continue;
    const key = `${r.credential}|${r.reason}|${r.permission}|${r.account_id}`;
    const g = groups.get(key) ?? { reason: r.reason ?? 'no_token', credential: r.credential, permission: r.permission, days: [], accountId: r.account_id || null, at: null };
    if (!g.days.includes(r.day)) g.days.push(r.day);
    if (!g.at || r.updated_at > g.at) g.at = r.updated_at;
    groups.set(key, g);
  }
  const rereads = sources.every((s) => REREAD_SOURCES.includes(s));
  return [...groups.values()]
    .map((g) => {
      const since = rereads && g.credential ? credentialsOk[g.credential] : undefined;
      return { ...g, days: g.days.sort(), ...(since && g.at && since > g.at ? { readingAgainSince: since } : {}) };
    })
    .sort((a, b) => (a.days[0]! < b.days[0]! ? -1 : 1));
}

/** Days as whole cents without drift (centsByDay), each with its provenance. */
function daysOf(amounts: [string, number][], prov: (day: string) => CostProvenance, today: string, estimate?: Map<string, number>): CostLedgerDay[] {
  const cents = centsByDay(amounts);
  return amounts.map(([day]) => {
    const p = prov(day);
    const est = estimate?.get(day);
    return { day, usd: (cents.get(day) ?? 0) / 100, provenance: p, complete: p === 'final' && day < today, ...(est !== undefined ? { estimateUsd: r2(est) } : {}) };
  });
}

/** The 7-day trailing projection of a line from its days: the month so far plus the average of the last 7 full days (without a one-time burst) for the days left. */
function trailing(days: CostLedgerDay[], now: Date): number {
  const today = now.toISOString().slice(0, 10);
  const mtd = days.reduce((s, d) => s + d.usd, 0);
  const full = days.filter((d) => d.day < today).slice(-7);
  const avg = steadyMean(full.map((d) => d.usd));
  const dim = daysInMonthOf(now);
  const elapsed = now.getUTCDate() - 1 + (now.getTime() - Date.parse(`${today}T00:00:00Z`)) / DAY;
  return r2(mtd + avg * Math.max(0, dim - elapsed));
}

function line(id: CostLineId, vendor: CostVendor, days: CostLedgerDay[], projected: number, meters: CostMeterQuota[], access: CostAccess[], source: string, extra: Partial<CostLedgerLine> = {}): CostLedgerLine {
  const last = days[days.length - 1];
  const mtd = r2(days.reduce((s, d) => s + d.usd, 0));
  return {
    id,
    vendor,
    mtd,
    today: last?.usd ?? 0,
    projected: r2(Math.max(projected, mtd)),
    provenance: weakestProvenance(days.map((d) => d.provenance)),
    todayProvenance: last?.provenance ?? 'measured',
    days,
    meters,
    access,
    source,
    ...extra,
  };
}

/**
 * Cloudflare meters against their allowances. Workers Paid: the monthly allowances (Workers AI's
 * per day). Free: the daily limits (today against the day's limit; the overage is what the free
 * plan would have refused) and the storage caps; R2's free tier is the same on both.
 */
function cfQuotas(keys: readonly CfMeterKey[], input: LedgerInput, prov: CostProvenance, account = false): CostMeterQuota[] {
  const { meterDays, billed, plans, now } = input;
  const today = now.toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const days = [...meterDays].filter(([d]) => d.startsWith(month) && d <= today).sort(([a], [b]) => (a < b ? -1 : 1));
  const todayUse = meterDays.get(today) ?? {};
  const latest = days.length ? days[days.length - 1]![1] : {};
  return keys
    .filter((k) => CF_METERS[k].source !== 'none')
    .map((k): CostMeterQuota => {
      const m = CF_METERS[k] as { included: number; perDay?: boolean };
      const unit = UNIT_OF(k);
      const storage = STORAGE_METERS.includes(k);
      const used = storage ? num(latest[k]) : num(billed.usage.mtd[k]);
      const perDay = (limit: number): CostMeterQuota => {
        const over = days.reduce((s, [, u]) => s + Math.max(0, num(u[k]) - limit), 0);
        const t = num(todayUse[k]);
        return { key: k, unit, used, included: limit, period: 'day', remaining: Math.max(0, limit - t), overage: over, today: { used: t, included: limit, remaining: Math.max(0, limit - t), overage: Math.max(0, t - limit) }, provenance: prov, ...(account ? { account } : {}) };
      };
      const monthly = (inc: number, period: 'month' | 'total'): CostMeterQuota => ({ key: k, unit, used, included: inc, period, remaining: Math.max(0, inc - used), overage: Math.max(0, used - inc), provenance: prov, ...(account ? { account } : {}) });
      if (plans.workersPaid || CF_ANY_PLAN_METERS.includes(k)) return m.perDay ? perDay(m.included) : monthly(m.included, 'month');
      const daily = CF_FREE_DAILY[k];
      if (daily !== undefined) return perDay(daily);
      const total = CF_FREE_TOTAL[k];
      if (total !== undefined) return monthly(total, 'total');
      // Not on the free plan at all (Containers, Logpush): no allowance to show
      return { key: k, unit, used, included: null, period: 'month', remaining: null, overage: 0, provenance: prov };
    });
}

/** The ledger: every line of the month, with provenance, quotas and access, from loaded data (pure). */
export function buildLedger(input: LedgerInput): CostLedger {
  const { now, meterDays, billed, ai, plans, sourceDays } = input;
  // The Workers Paid fee at the admin-managed rate (Costs → Settings → Rates), else the built-in one
  const planUsd = input.planUsd ?? WORKERS_PAID_USD;
  const today = now.toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const dim = daysInMonthOf(now);
  const days = monthDays(now);
  const byDay = new Map<string, CostSourceDayRow[]>();
  for (const r of sourceDays) {
    if (!r.day.startsWith(month)) continue;
    const k = `${r.source}|${r.day}`;
    byDay.set(k, [...(byDay.get(k) ?? []), r]);
  }
  const lines: CostLedgerLine[] = [];

  // Cloudflare: the month's bill through each day (storage accrues by the day's share; today's by
  // how far the data reaches), each product's day the difference to the day before
  const todayShare = Math.max(0, Math.min(1, (Math.min(input.coveredUntil.getTime(), now.getTime()) - Date.parse(`${today}T00:00:00Z`)) / DAY));
  const cum: MeterUsage = {};
  const daily: Partial<Record<CfMeterKey, number[]>> = { workers_ai_neurons: [] };
  const estDaily: number[] = [];
  const bills = days.map((day) => {
    const u = meterDays.get(day) ?? {};
    for (const [k, v] of Object.entries(u) as [CfMeterKey, number][]) {
      if (k === 'workers_ai_neurons') continue;
      cum[k] = (cum[k] ?? 0) + (STORAGE_METERS.includes(k) ? (v * (day === today ? todayShare : 1)) / dim : v);
    }
    daily.workers_ai_neurons!.push(aiNeuronsOf(ai, day));
    estDaily.push(ai.estimate.get(day) ?? 0);
    return { bill: billMonth(cum, { daysInMonth: dim, meters: input.meters, daily: { workers_ai_neurons: [...daily.workers_ai_neurons!] } }), aiEstimate: billLine('workers_ai_neurons', 0, { daysInMonth: dim, meters: input.meters, daily: { workers_ai_neurons: [...estDaily] } }).cost };
  });
  const products = Object.keys(CF_PRODUCT_METERS) as (keyof typeof CF_PRODUCT_METERS)[];
  for (const p of products) {
    const keys = CF_PRODUCT_METERS[p];
    const source = SOURCE_OF[p]!;
    const amounts = days.map((day, i): [string, number] => [day, planCost(bills[i]!.bill, keys, plans.workersPaid) - (i ? planCost(bills[i - 1]!.bill, keys, plans.workersPaid) : 0)]);
    const isAi = p === 'workers_ai';
    // Workers AI on a day the collector did not read is our estimate; other products without a
    // row are days collected before cost_source_days existed (Cloudflare's figures, not final)
    // A day with Cloudflare's figures in the tables was read (by an earlier run, or before the account move) whatever a later refusal says
    const collected = (day: string) => !isAi && keys.some((k) => num(meterDays.get(day)?.[k]) > 0);
    const prov = (day: string): CostProvenance => {
      if (isAi) return ai.measured.has(day) ? provOfState(dayState(byDay, source, day), 'measured', true) : 'estimate';
      const state = dayState(byDay, source, day);
      return state === 'no_access' && collected(day) ? 'measured' : provOfState(state, 'measured', false);
    };
    const aiEstimate = isAi && plans.workersPaid ? new Map(days.map((day, i) => [day, bills[i]!.aiEstimate - (i ? bills[i - 1]!.aiEstimate : 0)] as const).filter(([day]) => ai.measured.has(day))) : undefined;
    const ds = daysOf(amounts, prov, today, aiEstimate);
    const mprov = weakestProvenance(ds.map((d) => d.provenance));
    const anyMeasured = isAi && days.some((d) => ai.measured.has(d));
    lines.push(
      line(p, 'cloudflare', ds, planCost(billed.projected, keys, plans.workersPaid), cfQuotas(keys, input, mprov, isAi && anyMeasured), accessOf(sourceDays, [source], month, collected, input.credentialsOk), isAi ? (anyMeasured ? 'cf_ai_graphql' : 'ai_usage_estimate') : p === 'containers' ? 'cf_containers_graphql' : 'cf_graphql', {
        ...(anyMeasured && plans.workersPaid ? { estimateMtd: r2(bills[bills.length - 1]!.aiEstimate) } : {}),
        ...(p === 'containers' && input.transcodes ? { perUse: perUseOf(ds, input.transcodes) } : {}),
      }),
    );
  }

  // The Workers Paid fee, spread over the month's days like the fixed costs
  const planDays = daysOf(
    days.map((d) => [d, plans.workersPaid ? (planUsd / dim) * dayElapsed(d, now) : 0]),
    (d) => (plans.plans.workers_paid.source === 'unknown' ? 'estimate' : d < today ? 'final' : 'measured'),
    today,
  );
  const planAccess: CostAccess[] =
    plans.detected?.access === 'no_billing_read' && plans.plans.workers_paid.source !== 'admin'
      ? [{ reason: 'missing_permission', credential: 'cloudflare', permission: 'billing', days: [], accountId: null, at: plans.detected.at }]
      : [];
  lines.push(line('plan', 'cloudflare', planDays, plans.workersPaid ? planUsd : 0, [], planAccess, `plan_${plans.plans.workers_paid.source}`));

  // Bunny and Resend: the collector's billing pulls (cost_product_daily)
  const productOf = (product: string) => {
    const m = new Map<string, { cost: number; quantity: number }>();
    for (const r of input.productDays) {
      if (r.product !== product || !r.day.startsWith(month) || r.day > today) continue;
      const e = m.get(r.day) ?? { cost: 0, quantity: 0 };
      m.set(r.day, { cost: e.cost + num(r.cost), quantity: e.quantity + num(r.quantity) });
    }
    return m;
  };
  const bunny = productOf('bunny');
  const bunnyDays = daysOf(
    days.map((d) => [d, bunny.get(d)?.cost ?? 0]),
    (d) => provOfState(dayState(byDay, 'bunny', d), bunny.has(d) ? 'measured' : 'estimate', false),
    today,
  );
  lines.push(line('bunny', 'bunny', bunnyDays, trailing(bunnyDays, now), [], accessOf(sourceDays, ['bunny'], month), 'bunny_billing'));

  const resend = productOf('resend');
  const resendDays = daysOf(
    days.map((d) => [d, resend.get(d)?.cost ?? 0]),
    (d) => provOfState(dayState(byDay, 'resend', d), resend.has(d) ? 'measured' : 'estimate', false),
    today,
  );
  const resendPlan = RESEND_PLANS[input.resendPlan] ?? RESEND_PLANS.free;
  const emails = [...resend.values()].reduce((s, e) => s + e.quantity, 0);
  const resendProv = weakestProvenance(resendDays.map((d) => d.provenance));
  lines.push(
    line('resend', 'resend', resendDays, trailing(resendDays, now), [{ key: 'resend_emails', unit: 'emails', used: emails, included: resendPlan.included, period: 'month', remaining: Math.max(0, resendPlan.included - emails), overage: Math.max(0, emails - resendPlan.included), provenance: resendProv }], accessOf(sourceDays, ['resend'], month), 'resend_emails'),
  );

  // DeepL: our own records at its list price
  const deepl = new Map(input.deepl.filter((d) => d.day.startsWith(month)).map((d) => [d.day, d]));
  const deeplDays = daysOf(days.map((d) => [d, deepl.get(d)?.usd ?? 0]), () => 'estimate', today);
  const chars = [...deepl.values()].reduce((s, d) => s + d.chars, 0);
  lines.push(line('deepl', 'deepl', deeplDays, trailing(deeplDays, now), [{ key: 'deepl_chars', unit: 'chars', used: chars, included: null, period: 'month', remaining: null, overage: 0, provenance: 'estimate' }], accessOf(sourceDays, ['deepl'], month), 'deepl_estimate'));

  // Fixed and other costs: what the admin entered, accrued by the minute
  const fixedDays = daysOf(days.map((d) => [d, fixedCostsDay(input.fixedItems, d) * dayElapsed(d, now)]), (d) => (d < today ? 'final' : 'measured'), today);
  const fixedMonth = r2(Array.from({ length: dim }, (_, i) => fixedCostsDay(input.fixedItems, `${month}-${String(i + 1).padStart(2, '0')}`)).reduce((a, b) => a + b, 0));
  lines.push(line('fixed', 'fixed', fixedDays, fixedMonth, [], [], 'fixed_costs'));

  return {
    month,
    today,
    lines,
    plans: { ...plans.plans, detectedAccess: plans.detected?.access ?? 'unknown', ratePlans: plans.detected?.ratePlans ?? [] },
    bursts: burstsOf(lines, today, input.importsByDay),
  };
}

/** The Containers line's cost per upload and per media hour: its billed month to date over what the transcoder finished. */
function perUseOf(days: CostLedgerDay[], t: { uploads: number; mediaHours: number }): CostPerUse {
  const mtd = days.reduce((s, d) => s + d.usd, 0);
  return {
    uploads: t.uploads,
    mediaHours: Math.round(t.mediaHours * 10) / 10,
    perUpload: t.uploads > 0 ? Math.round((mtd / t.uploads) * 1000) / 1000 : null,
    perMediaHour: t.mediaHours > 0 ? Math.round((mtd / t.mediaHours) * 1000) / 1000 : null,
  };
}

/** Uploads the transcoder finished this month and their media hours (SEARCH_DB media_jobs, one row per video). */
export async function loadTranscodes(db: D1Database | undefined, month: string): Promise<{ uploads: number; mediaHours: number } | undefined> {
  if (!db) return undefined;
  try {
    const row = await db
      .prepare("SELECT COUNT(*) AS n, SUM(duration_seconds) AS s FROM media_jobs WHERE status = 'ready' AND ready_at >= ? AND ready_at < ?")
      .bind(`${month}-01`, `${month}-32`)
      .first<{ n: number; s: number | null }>();
    return { uploads: num(row?.n), mediaHours: num(row?.s) / 3600 };
  } catch (error) {
    logger.warn('[CostLedger] Transcodes unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    return undefined;
  }
}

/** A burst must be at least this much over a usual day to be worth saying (cents of noise are not a burst). */
const BURST_MIN_USD = 1;

/**
 * The one-time bursts the projections leave out (lib/steady.ts), by day: each line's last 7 full
 * days, its burst day when it is at least BURST_MIN_USD over the line's usual day, with the videos
 * bulk imported that day as the reason.
 */
export function burstsOf(lines: CostLedgerLine[], today: string, importsByDay: Map<string, number> = new Map()): CostBurst[] {
  const byDay = new Map<string, CostBurst>();
  for (const l of lines) {
    if (l.id === 'plan' || l.id === 'fixed') continue;
    const full = l.days.filter((d) => d.day < today).slice(-7);
    const i = burstIndex(full.map((d) => d.usd));
    if (i < 0) continue;
    const day = full[i]!;
    const usual = steadyMean(full.map((d) => d.usd));
    if (day.usd - usual < BURST_MIN_USD) continue;
    const b = byDay.get(day.day) ?? { day: day.day, usd: 0, usualUsd: 0, lines: [], imports: importsByDay.get(day.day) ?? 0 };
    b.usd = r2(b.usd + day.usd);
    b.usualUsd = r2(b.usualUsd + usual);
    b.lines.push(l.id);
    byDay.set(day.day, b);
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
}

/** Videos bulk imported per UTC day since `since` (REPORTS_DB import_items with an import.attach job). */
export async function loadImportsByDay(db: D1Database | undefined, since: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!db) return out;
  try {
    const rows = (await db.prepare("SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM import_items WHERE attach_job_id IS NOT NULL AND created_at >= ? GROUP BY day").bind(since).all<{ day: string; n: number }>()).results ?? [];
    for (const r of rows) out.set(r.day, num(r.n));
  } catch (error) {
    // Before migration 0047 (no attach_job_id) a burst still shows, without its reason
    logger.warn('[CostLedger] Imports per day unavailable', { error: error instanceof Error ? error.message.slice(0, 200) : String(error) });
  }
  return out;
}

/** The ledger's overall total (every line), for the budget comparison and tests. */
export const ledgerTotal = (l: CostLedger) => sumLedgerLines(l.lines, monthDaysOf(l));
const monthDaysOf = (l: CostLedger) => l.lines[0]?.days.map((d) => d.day) ?? [];

/** When each credential was last set or passed a test, for the credentials whose last test passed. */
export async function loadCredentialsOk(db: D1Database | undefined): Promise<Partial<Record<CostAccessCredential, string>>> {
  const out: Partial<Record<CostAccessCredential, string>> = {};
  for (const r of await rows<{ provider: CostAccessCredential; updated_at: string; test_ok: number | null; test_at: string | null }>(db, 'SELECT provider, updated_at, test_ok, test_at FROM cost_credentials WHERE test_ok = 1')) {
    out[r.provider] = r.test_at && r.test_at > r.updated_at ? r.test_at : r.updated_at;
  }
  return out;
}

export async function loadSourceDays(db: D1Database | undefined, month: string): Promise<CostSourceDayRow[]> {
  return rows<CostSourceDayRow>(db, 'SELECT source, account_id, day, state, credential, reason, permission, detail, updated_at FROM cost_source_days WHERE day >= ?', `${month}-01`);
}
