/**
 * The collector's work runs as queued jobs (COST-1; owner rule: background work goes through
 * queues with retry, a DLQ, and failures flagged on the admin Errors page).
 *
 *   crons ──enqueue──▶ COST_JOBS_QUEUE (al-ummah-cost-jobs[-qa|-stage]) ──▶ queue() below
 *                          │ failure: retry with backoff (1, 2, 4, 8, 16 min), MAX_ATTEMPTS in all
 *                          ▼ last attempt failed
 *                 Errors page needs-action item (key cost-job:<job>, Retry = admin-api "cost-job")
 *                          ▼ consumer itself crashed
 *                 al-ummah-cost-jobs-dlq[-env] ──▶ dlq() flags the same item (backstop)
 *
 * Jobs are idempotent (every write is an upsert of a day or an hour), so a retry or a manual Retry
 * never double counts. With no queue bound (local dev, tests) a cron runs its jobs inline.
 * A job with no credential to use is skipped, never failed: the Costs page asks for the key.
 */
import { COST_JOB_KINDS, COST_JOB_VERSION, costJobKey, parseCostAlertSettings, reportNeedsAction, resolveNeedsAction, type CostJob, type CostJobKind, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';
import { cloudflareToken, recordCollectorState, storedCredential, type CredentialEnv } from './credentials';
import { parseEnvs } from './manifest';
import { bunnyDayRow, countResendEmails, fetchAccountUsage, fetchAnalyticsBill, fetchBunnyMonthCharges, fetchContainers, monthBefore, ProductFetchError, resendDayRow, upsertAccountUsage, upsertContainerDays, upsertProductRows } from './products';
import { logger } from './logger';
import { loadRatesSetting } from './pricing';
import { type DayToken, daysToFinalize, daysToRetry, movedFrom, fetchAiUsage, fetchPlans, recordPlansDetected, recordSourceDay, refusalOf, tokenForDay, upsertAiUsage } from './accuracy';
import { NO_PROGRESS, rangeOf, runProgress, type JobProgress } from './progress';
import type { CostSource } from '@al-ummah/shared-types';

// The job's shape is shared with admin-api, which queues manual runs (shared-types cost-jobs.ts)
export { COST_JOB_KINDS, COST_JOB_VERSION };
export type { CostJob, CostJobKind };

/** Keep equal to max_retries + 1 of the cost-jobs consumer in wrangler*.jsonc. */
export const MAX_ATTEMPTS = 6;

export function backoffSeconds(attempts: number): number {
  return Math.min(60 * 2 ** Math.max(0, attempts - 1), 1800);
}

export function isCostJob(body: unknown): body is CostJob {
  if (!body || typeof body !== 'object') return false;
  const b = body as Partial<CostJob>;
  if (b.v !== COST_JOB_VERSION || typeof b.job !== 'string' || !(COST_JOB_KINDS as readonly string[]).includes(b.job)
    || typeof b.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(b.at)
    || !Number.isFinite(Date.parse(b.at))) return false;
  // A manual run's progress row id (admin-api: crypto.randomUUID())
  if (b.run !== undefined && (typeof b.run !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(b.run))) return false;
  if (b.day === undefined) return true;
  if (typeof b.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.day)) return false;
  const day = new Date(b.day);
  return Number.isFinite(day.getTime()) && day.toISOString().startsWith(b.day + 'T');
}

/** Errors page key of a job (one item per job and day, so Retry re-runs exactly that one). */
/**
 * The needs-action item of a job. The hourly collection is one standing item (each failed hour
 * updates it and counts up; the next good hour resolves it), not one item per hour: production
 * had 66 open "Cost collection failed" items for one cause (2026-11-18). Day jobs keep one per day.
 */
export const jobKey = costJobKey;

/**
 * A provider refused the credential (HTTP 401/403): a configuration problem, not a passing one.
 * Retrying it only repeats the refusal (stage 2026-11: 378 hourly failures, one Containers item per
 * day, all for one dead token), so it is flagged at once on one standing item per job kind, which
 * the next good run of that kind resolves (#2203).
 */
export function isCredentialRefusal(detail: string | undefined): boolean {
  return !!detail && /\b(?:answered HTTP|refused the key \(HTTP) ?(?:401|403)\b/.test(detail);
}

/** The standing item of a job kind whose credential was refused, whatever the day. */
export const refusedKey = (j: Pick<CostJob, 'job'>) => `cost-job:${j.job}:refused`;

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const daysBefore = (d: Date, n: number) => dayOf(new Date(d.getTime() - n * 86_400_000));

/** What each cron plans. Hourly: collection, today's containers and Bunny. Daily: the final pass of yesterday. */
export function plannedJobs(cron: 'hourly' | 'daily', at: Date): CostJob[] {
  const iso = at.toISOString();
  const job = (kind: CostJobKind, day?: string): CostJob => ({ v: COST_JOB_VERSION, job: kind, at: iso, ...(day ? { day } : {}) });
  if (cron === 'hourly') return [job('hourly'), job('containers', dayOf(at)), job('bunny', dayOf(at)), job('account', dayOf(at)), job('ai', dayOf(at))];
  return [
    job('daily'),
    job('containers', daysBefore(at, 1)),
    job('bunny', daysBefore(at, 1)),
    job('resend', daysBefore(at, 1)),
    job('resend', dayOf(at)),
    job('account', daysBefore(at, 1)),
    // Yesterday's final Workers AI figure, and the month's earlier days not final yet (both accounts)
    job('ai', daysBefore(at, 1)),
    job('plans', dayOf(at)),
  ];
}

export interface JobsEnv extends CredentialEnv, ErrorReporterEnv {
  COST_JOBS_QUEUE?: { sendBatch(messages: { body: CostJob; contentType?: 'json' }[]): Promise<void> };
  CLOUDFLARE_ACCOUNT_ID?: string;
  COLLECT_ENVS?: string;
  /** "<old account id>@<first day on this account>": December days before the move are read from the old account (COSTS-ACCURACY). */
  CF_MOVED_FROM?: string;
}

export interface JobOutcome {
  status: 'ok' | 'skipped' | 'failed';
  rows?: number;
  detail?: string;
  /** A failure a retry will not fix (e.g. a refused key): flagged at once. */
  permanent?: boolean;
}

export type JobRunner = (job: CostJob, env: JobsEnv, ctx: ExecutionContextLike | undefined, fetchImpl: typeof fetch, progress?: JobProgress) => Promise<JobOutcome>;

/** Product jobs. hourly/daily are wired in by index.ts (collect.ts), so this module has no cycle. */
export async function runProductJob(job: CostJob, env: JobsEnv, fetchImpl: typeof fetch, now = new Date(), progress: JobProgress = NO_PROGRESS): Promise<JobOutcome> {
  const day = job.day ?? dayOf(now);
  const today = dayOf(now);
  try {
    if (job.job === 'containers') {
      if (!env.CLOUDFLARE_ACCOUNT_ID) return { status: 'skipped', detail: 'no Cloudflare account configured' };
      const { source } = await cloudflareToken(env);
      // The admin-managed rates (Costs → Settings → Rates), read once for the run; built-in when unset
      const rates = await loadRatesSetting(env.COSTS_DB);
      const tokenOf = dayTokens(env);
      const t = await tokenOf(day);
      const readDay = async (dt: DayToken, d: string) => {
        const more = await fetchContainers(dt.token, dt.accountId, d, parseEnvs(env.COLLECT_ENVS), fetchImpl, rates);
        await upsertContainerDays(env.COSTS_DB, more.apps, now);
        await upsertProductRows(env.COSTS_DB, more.rows, now);
        return more.apps.length + more.rows.length;
      };
      // What this run reads: its day, then (a closed day) the month's days collected before per-app
      // rows existed and the month's days not final yet; (today) the no-access days whose credential
      // was set or passed a test since they were tried (daysToRetry: the rest of a re-read the daily
      // pass's MAX_FINALIZE left, or one whose queued run never came)
      const backfill = day === today ? [] : await containerDaysToBackfill(env.COSTS_DB, day);
      const earlierDays = (await earlierToRead(env, 'containers', day, today, tokenOf)).filter((d) => !backfill.includes(d));
      const total = 1 + backfill.length + earlierDays.length;
      let done = 0;
      await progress.update({ step: 'day', done, total, ...rangeOf([day, ...backfill, ...earlierDays]) });
      // The run's own day. Not read (no token for its account, or refused): the earlier days are read
      // all the same (another account's token, the old one's say, may be set), then the day is reported
      const refused: Refusals = new Map();
      let rows = 0;
      let dayRead = false;
      let dayError: unknown = null;
      if (!t.token) {
        await recordSourceDay(env.COSTS_DB, { source: 'containers', accountId: t.accountId, day, state: 'no_access', credential: t.credential, reason: 'no_token' }, now);
      } else {
        try {
          rows = await readDay(t, day);
          await recordSourceDay(env.COSTS_DB, { source: 'containers', accountId: t.accountId, day, state: day < today ? 'final' : 'measured', credential: t.credential }, now);
          dayRead = true;
        } catch (error) {
          const r = refusalOf(error, 'containers');
          if (r) {
            await recordSourceDay(env.COSTS_DB, { source: 'containers', accountId: t.accountId, day, state: 'no_access', credential: t.credential, ...r }, now);
            refused.set(refusalKey(t), r);
          }
          dayError = error;
        }
      }
      await progress.update({ step: backfill.length + earlierDays.length ? 'earlier' : 'day', done: ++done });
      // Days of the month collected before per-app rows existed: fetched once, so the month's
      // Containers lines (and their allowances) count the whole month, not just the days since
      // (the daily pass only: a day Cloudflare no longer has is asked for at most once a day)
      let backfilled = 0;
      for (const earlier of backfill) {
        const et = await tokenOf(earlier);
        if (et.token && !refused.has(refusalKey(et))) {
          try {
            await readDay(et, earlier);
            await recordSourceDay(env.COSTS_DB, { source: 'containers', accountId: et.accountId, day: earlier, state: 'final', credential: et.credential }, now);
            backfilled++;
          } catch (error) {
            const r = refusalOf(error, 'containers');
            if (!r) throw error;
            refused.set(refusalKey(et), r);
          }
        }
        await progress.update({ done: ++done });
      }
      // The month's closed days not read as final yet (the old account's before the move, once its token is set)
      const finalized = await finalizeEarlier(env, 'containers', earlierDays, now, async (et, d) => void (await readDay(et, d)), () => progress.update({ done: ++done }), tokenOf, refused);
      backfilled += finalized.read;
      const unread = finalized.unread + (dayRead ? 0 : 1);
      await progress.update({ unread });
      const said = [backfilled ? `backfilled ${backfilled} day(s)` : '', finalized.unread ? `${finalized.unread} day(s) still not readable` : ''].filter(Boolean).join('; ');
      if (dayError) {
        // Today's running total is refreshed every hour and yesterday's final pass runs daily: a
        // rate-limited hour is skipped, not retried into the same limit and flagged (prod
        // 2026-11-18: 23 flags for one day). The daily pass still retries and flags.
        if (dayError instanceof ProductFetchError && dayError.status === 429 && day === today) return { status: 'skipped', detail: ['Containers API rate-limited; next hour', said].filter(Boolean).join('; ') };
        throw withDetail(dayError, said);
      }
      if (!t.token) return { status: 'skipped', detail: [t.credential === 'cloudflare_old' ? 'no token for the account before the move' : 'no Cloudflare token', said].filter(Boolean).join('; ') };
      return { status: 'ok', rows, detail: [`token ${source}`, said].filter(Boolean).join('; ') };
    }
    if (job.job === 'account') {
      // The whole account's billable usage, month to date (other projects on the account included)
      const { token } = await cloudflareToken(env);
      if (!token || !env.CLOUDFLARE_ACCOUNT_ID) return { status: 'skipped', detail: 'no Cloudflare token' };
      const from = dayOf(new Date(+now - 30 * 86400_000));
      const usage = await fetchAccountUsage(token, env.CLOUDFLARE_ACCOUNT_ID, from, dayOf(new Date(+now + 86400_000)), fetchImpl, now);
      const access = usage === 'no_access' ? 'no_billing_read' : usage === 'unavailable' ? 'unavailable' : 'ok';
      let bill = typeof usage === 'object' ? usage.bill : null;
      if (!bill) {
        const settings = parseCostAlertSettings((await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'alerts'").first<{ value: string }>())?.value);
        bill = await fetchAnalyticsBill(token, env.CLOUDFLARE_ACCOUNT_ID, now, settings.billingCycleStartDay, fetchImpl);
      }
      if (typeof usage !== 'object') {
        await recordAccountUsageAccess(env.COSTS_DB, access, now, bill);
        return { status: 'skipped', detail: usage === 'no_access' ? ACCOUNT_USAGE_NO_ACCESS : ACCOUNT_USAGE_UNAVAILABLE };
      }
      await upsertAccountUsage(env.COSTS_DB, usage.rows, now);
      await recordAccountUsageAccess(env.COSTS_DB, access, now, bill);
      return { status: 'ok', rows: usage.rows.length };
    }
    if (job.job === 'bunny') {
      const key = await storedCredential(env, 'bunny');
      if (!key) {
        await recordSourceDay(env.COSTS_DB, { source: 'bunny', accountId: '', day, state: 'no_access', credential: 'bunny', reason: 'no_token' }, now);
        return { status: 'skipped', detail: 'no Bunny key' };
      }
      let charges: number;
      try {
        charges = await fetchBunnyMonthCharges(key, fetchImpl);
      } catch (error) {
        if (isCredentialRefusal(error instanceof Error ? error.message : '')) await recordSourceDay(env.COSTS_DB, { source: 'bunny', accountId: '', day, state: 'no_access', credential: 'bunny', reason: 'invalid', detail: (error as Error).message }, now);
        throw error;
      }
      // A day before this month's start (the daily pass of the 1st for the 31st) cannot be split from one figure
      if (day.slice(0, 7) !== today.slice(0, 7)) return { status: 'skipped', detail: 'previous month is closed' };
      const earlier = await monthBefore(env.COSTS_DB, 'bunny', day, 'cost_usd');
      await upsertProductRows(env.COSTS_DB, [bunnyDayRow(day, charges, earlier)], now);
      // Bunny's figure is the month so far: a day is final only once the month is closed
      await recordSourceDay(env.COSTS_DB, { source: 'bunny', accountId: '', day, state: 'measured', credential: 'bunny' }, now);
      return { status: 'ok', rows: 1 };
    }
    if (job.job === 'resend') {
      const key = await storedCredential(env, 'resend');
      if (!key) {
        await recordSourceDay(env.COSTS_DB, { source: 'resend', accountId: '', day, state: 'no_access', credential: 'resend', reason: 'no_token' }, now);
        return { status: 'skipped', detail: 'no Resend key' };
      }
      let counted: { count: number; complete: boolean };
      try {
        counted = await countResendEmails(key, day, fetchImpl);
      } catch (error) {
        if (isCredentialRefusal(error instanceof Error ? error.message : '')) await recordSourceDay(env.COSTS_DB, { source: 'resend', accountId: '', day, state: 'no_access', credential: 'resend', reason: 'missing_permission', detail: (error as Error).message }, now);
        throw error;
      }
      const { count, complete } = counted;
      const settings = parseCostAlertSettings((await env.COSTS_DB.prepare("SELECT value FROM cost_settings WHERE key = 'alerts'").first<{ value: string }>())?.value);
      const earlier = await monthBefore(env.COSTS_DB, 'resend', day, 'quantity');
      await upsertProductRows(env.COSTS_DB, [resendDayRow(day, count, earlier, settings.resendPlan)], now);
      await recordSourceDay(env.COSTS_DB, { source: 'resend', accountId: '', day, state: complete && day < today ? 'final' : 'measured', credential: 'resend' }, now);
      return { status: 'ok', rows: 1, detail: complete ? undefined : 'count capped at the page limit' };
    }
    if (job.job === 'ai') {
      if (!env.CLOUDFLARE_ACCOUNT_ID) return { status: 'skipped', detail: 'no Cloudflare account configured' };
      const read = async (t: DayToken, d: string) => upsertAiUsage(env.COSTS_DB, t.accountId, d, await fetchAiUsage(t.token, t.accountId, d, fetchImpl), now);
      const tokenOf = dayTokens(env);
      const t = await tokenOf(day);
      // Yesterday's final pass reads the month's days not final yet; today's hourly pass, the no-access days whose credential was set since
      const earlierDays = await earlierToRead(env, 'workers_ai', day, today, tokenOf);
      let done = 0;
      await progress.update({ step: 'day', done, total: 1 + earlierDays.length, ...rangeOf([day, ...earlierDays]) });
      // The run's own day; not read (no token, refused), the earlier days are read all the same, then it is reported
      const refused: Refusals = new Map();
      let rows = 0;
      let dayRead = false;
      let dayError: unknown = null;
      if (!t.token) {
        await recordSourceDay(env.COSTS_DB, { source: 'workers_ai', accountId: t.accountId, day, state: 'no_access', credential: t.credential, reason: 'no_token' }, now);
      } else {
        try {
          rows = await read(t, day);
          await recordSourceDay(env.COSTS_DB, { source: 'workers_ai', accountId: t.accountId, day, state: day < today ? 'final' : 'measured', credential: t.credential }, now);
          dayRead = true;
        } catch (error) {
          const r = refusalOf(error, 'analytics');
          if (r) {
            await recordSourceDay(env.COSTS_DB, { source: 'workers_ai', accountId: t.accountId, day, state: 'no_access', credential: t.credential, ...r }, now);
            refused.set(refusalKey(t), r);
          }
          dayError = error;
        }
      }
      await progress.update({ step: earlierDays.length ? 'earlier' : 'day', done: ++done });
      const more = await finalizeEarlier(env, 'workers_ai', earlierDays, now, async (et, d) => void (await read(et, d)), () => progress.update({ done: ++done }), tokenOf, refused);
      await progress.update({ unread: more.unread + (dayRead ? 0 : 1) });
      const said = [more.read ? `finalized ${more.read} earlier day(s)` : '', more.unread ? `${more.unread} day(s) still not readable` : ''].filter(Boolean).join('; ');
      if (dayError) throw withDetail(dayError, said);
      return { status: t.token ? 'ok' : 'skipped', rows, detail: t.token ? said || undefined : ['no token for the account that ran this day', said].filter(Boolean).join('; ') };
    }
    if (job.job === 'plans') {
      const { token } = await cloudflareToken(env);
      if (!token || !env.CLOUDFLARE_ACCOUNT_ID) return { status: 'skipped', detail: 'no Cloudflare token' };
      const detected = await fetchPlans(token, env.CLOUDFLARE_ACCOUNT_ID, fetchImpl, now);
      await recordPlansDetected(env.COSTS_DB, detected, now);
      // Optional like the account totals: without Billing Read the admin sets the plan on the Costs page
      return detected.access === 'ok' ? { status: 'ok', rows: detected.ratePlans.length } : { status: 'skipped', detail: detected.access === 'no_billing_read' ? ACCOUNT_USAGE_NO_ACCESS : 'Cloudflare does not list subscriptions for this account (HTTP 404)' };
    }
    return { status: 'failed', detail: `not a product job: ${job.job}`, permanent: true };
  } catch (error) {
    const permanent = error instanceof ProductFetchError && !error.retryable;
    return { status: 'failed', detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300), permanent };
  }
}

async function recordRun(db: D1Database, job: CostJob, outcome: JobOutcome, attempts: number, started: Date): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO cost_job_runs (id, job, started_at, finished_at, status, attempts, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), `${job.job}${job.day ? `:${job.day}` : ''}`, started.toISOString(), new Date().toISOString(), outcome.status, attempts, outcome.detail ? outcome.detail.slice(0, 500) : null)
      .run();
  } catch (error) {
    logger.debug('[ops] Job run not recorded', { error: String(error) });
  }
}

/** The month's days before `day` with a containers cost but no per-app rows (collected before container_usage_daily). */
export async function containerDaysToBackfill(db: D1Database, day: string): Promise<string[]> {
  const rows = (await db
    .prepare(
      `SELECT DISTINCT p.day AS day FROM cost_product_daily p
       WHERE p.product = 'containers' AND p.day >= ? AND p.day < ? AND p.cost_usd > 0
         AND NOT EXISTS (SELECT 1 FROM container_usage_daily c WHERE c.day = p.day)
       ORDER BY p.day LIMIT 31`,
    )
    .bind(`${day.slice(0, 7)}-01`, day)
    .all<{ day: string }>()).results ?? [];
  return rows.map((r) => r.day);
}

/**
 * The month's earlier days a pass of `day` reads again. The closed-day pass (yesterday, daily or
 * queued by admin-api after a credential was set): every day not final yet, oldest first, at most
 * MAX_FINALIZE. The hourly pass (today): only no-access days whose credential was set or passed a
 * test since they were tried (daysToRetry), so a refused key is not asked again every hour while
 * a re-read the closed-day pass cut short, or one whose queued run never came, finishes within the
 * hour.
 */
export const MAX_FINALIZE = 10;

/** The token of each day, read once per account in a run (the old account's before the move, the current one's from it). */
export function dayTokens(env: JobsEnv): (day: string) => Promise<DayToken> {
  const moved = movedFrom(env);
  const memo = new Map<string, Promise<DayToken>>();
  return (day) => {
    const k = moved && day < moved.day ? 'old' : 'current';
    let t = memo.get(k);
    if (!t) memo.set(k, (t = tokenForDay(env, day)));
    return t;
  };
}

/** An account and credential refused in this run, and how (later days of it are recorded the same, not asked again). */
type Refusals = Map<string, NonNullable<ReturnType<typeof refusalOf>>>;
const refusalKey = (t: Pick<DayToken, 'accountId' | 'credential'>) => `${t.accountId}|${t.credential}`;

/** A day's error, with what the run still did after it (the earlier days) in its message. */
function withDetail(error: unknown, extra: string): unknown {
  if (!extra || !(error instanceof Error)) return error;
  if (error instanceof ProductFetchError) return new ProductFetchError(`${error.message}; ${extra}`, error.retryable, error.status, error.refusal);
  return new Error(`${error.message}; ${extra}`);
}

/**
 * The days to read, at most MAX_FINALIZE: those whose account has a token first (oldest first), so
 * days nothing can read yet (no token for their account) never take the slots of days that can be read.
 */
async function earlierToRead(env: JobsEnv, source: CostSource, day: string, today: string, tokenOf: (day: string) => Promise<DayToken>): Promise<string[]> {
  const days = day === today ? await daysToRetry(env.COSTS_DB, source, day) : await daysToFinalize(env.COSTS_DB, source, day, movedFrom(env)?.day ?? null);
  const usable: string[] = [];
  const none: string[] = [];
  for (const d of days) ((await tokenOf(d)).token ? usable : none).push(d);
  return [...usable, ...none].slice(0, MAX_FINALIZE);
}

/**
 * Reads earlier days of a source, each with the token of the account that ran it. A day without
 * that account's token is recorded as no access (the page says so) and skipped; a refused one too,
 * and once an account and credential is refused (here or on the run's own day, `refused`) its other
 * days are recorded the same without asking again: each is still marked tried, so the hourly pass
 * does not ask for them again until the credential changes.
 * Returns the days read and the days still not readable.
 */
async function finalizeEarlier(
  env: JobsEnv,
  source: CostSource,
  days: string[],
  now: Date,
  read: (t: DayToken, earlier: string) => Promise<void>,
  onDay: () => Promise<void> = async () => undefined,
  tokenOf: (day: string) => Promise<DayToken> = dayTokens(env),
  refused: Refusals = new Map(),
): Promise<{ read: number; unread: number }> {
  let read_ = 0;
  let unread = 0;
  for (const earlier of days) {
    const t = await tokenOf(earlier);
    if (!t.token) {
      await recordSourceDay(env.COSTS_DB, { source, accountId: t.accountId, day: earlier, state: 'no_access', credential: t.credential, reason: 'no_token' }, now);
      unread++;
      await onDay();
      continue;
    }
    const known = refused.get(refusalKey(t));
    if (known) {
      await recordSourceDay(env.COSTS_DB, { source, accountId: t.accountId, day: earlier, state: 'no_access', credential: t.credential, ...known }, now);
      unread++;
      await onDay();
      continue;
    }
    try {
      await read(t, earlier);
    } catch (error) {
      const r = refusalOf(error, source === 'containers' ? 'containers' : 'analytics');
      if (!r) throw error;
      refused.set(refusalKey(t), r);
      await recordSourceDay(env.COSTS_DB, { source, accountId: t.accountId, day: earlier, state: 'no_access', credential: t.credential, ...r }, now);
      unread++;
      await onDay();
      continue;
    }
    await recordSourceDay(env.COSTS_DB, { source, accountId: t.accountId, day: earlier, state: 'final', credential: t.credential }, now);
    read_++;
    await onDay();
  }
  return { read: read_, unread };
}

/** Why the account totals are missing, as the job run and the Costs page say it. */
export const ACCOUNT_USAGE_NO_ACCESS = 'the token cannot read billing (needs Account > Billing > Read)';
export const ACCOUNT_USAGE_UNAVAILABLE = 'Cloudflare does not serve billable usage to this account (HTTP 404)';

/** cost_settings 'account_usage': whether the token may read the account's billable usage, and when that was seen. */
async function recordAccountUsageAccess(db: D1Database, access: 'ok' | 'no_billing_read' | 'unavailable', now: Date, bill?: import('@al-ummah/shared-types').CfAccountBill | null): Promise<void> {
  await db
    .prepare("INSERT INTO cost_settings (key, value, updated_by, updated_at) VALUES ('account_usage', ?, 'cost-monitor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE excluded.updated_at >= cost_settings.updated_at")
    .bind(JSON.stringify({ access, at: now.toISOString(), bill }), now.toISOString())
    .run();
}

const TITLES: Record<CostJobKind, string> = {
  hourly: 'Cost collection failed',
  daily: 'Daily cost rollup failed',
  containers: 'Containers usage could not be collected',
  bunny: 'Bunny costs could not be collected',
  resend: 'Resend usage could not be collected',
  account: 'Cloudflare account usage could not be collected',
  ai: 'Workers AI usage could not be collected',
  plans: 'Cloudflare plans could not be read',
};

/** Flags a job that gave up on the Errors page, with Retry (admin-api builtin "cost-job"). */
export function flagJobFailure(env: JobsEnv, ctx: ExecutionContextLike | undefined, job: CostJob, reason: string, fetchImpl: typeof fetch): void {
  const key = isCredentialRefusal(reason) ? refusedKey(job) : jobKey(job);
  reportNeedsAction(
    'cost-monitor',
    env,
    ctx,
    {
      key,
      source: 'ops',
      title: TITLES[job.job],
      message: `${job.job}${job.day ? ` for ${job.day}` : ''}: ${reason}`.slice(0, 500),
      itemType: 'ops-cost',
      itemId: key,
      itemUrl: '/costs',
      retry: { kind: 'builtin', handler: 'cost-job', args: { job: job.job, at: job.at, ...(job.day ? { day: job.day } : {}) } },
      retryLabel: 'Run again',
    },
    fetchImpl,
  );
}

/**
 * Runs one job and says what the queue should do with it. A permanent failure or the last attempt
 * flags the admin and acks; earlier failures retry with backoff; success resolves a flagged item.
 */
export async function handleJob(
  job: CostJob,
  attempts: number,
  env: JobsEnv,
  ctx: ExecutionContextLike | undefined,
  run: JobRunner,
  fetchImpl: typeof fetch = fetch,
): Promise<'ack' | 'retry'> {
  const started = new Date();
  // A run someone asked for reports its progress (cost_job_progress); a scheduled one has no row
  const progress = runProgress(env.COSTS_DB, job);
  await progress?.start(attempts, started);
  let outcome: JobOutcome;
  try {
    outcome = await run(job, env, ctx, fetchImpl, progress ?? NO_PROGRESS);
  } catch (error) {
    outcome = { status: 'failed', detail: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300) };
  }
  await recordRun(env.COSTS_DB, job, outcome, attempts, started);
  if (outcome.status !== 'failed') {
    if (job.job === 'hourly' || job.job === 'daily') {
      const { source } = await cloudflareToken(env).catch(() => ({ source: 'none' as const }));
      await recordCollectorState(env.COSTS_DB, { tokenSource: source, job: job.job, status: outcome.status }, new Date());
    }
    await progress?.finish(outcome.status, outcome.detail);
    // The standing hourly item is closed by the next good hour, whatever attempt it took
    if (attempts > 1 || job.job === 'hourly') resolveNeedsAction(env, ctx, jobKey(job), fetchImpl);
    // A refused credential's standing item is closed by the next good run of that kind (a fixed key)
    if (outcome.status === 'ok' && job.job !== 'daily') resolveNeedsAction(env, ctx, refusedKey(job), fetchImpl);
    return 'ack';
  }
  if (!outcome.permanent && !isCredentialRefusal(outcome.detail) && attempts < MAX_ATTEMPTS) {
    logger.warn('[ops] Cost job failed; will retry', { job: job.job, day: job.day, attempts, error: outcome.detail });
    await progress?.retrying(attempts, outcome.detail);
    return 'retry';
  }
  logger.error('[ops] Cost job failed for good', { alert: 'cost_job_failed', job: job.job, day: job.day, attempts, error: outcome.detail });
  await progress?.finish('failed', outcome.detail ?? 'failed');
  flagJobFailure(env, ctx, job, outcome.detail ?? 'failed', fetchImpl);
  return 'ack';
}

export interface QueueMessageLike<T> {
  id: string;
  body: T;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** Plans a cron's jobs onto the queue, or runs them inline where no queue is bound. */
export async function planJobs(cron: 'hourly' | 'daily', at: Date, env: JobsEnv, ctx: ExecutionContextLike | undefined, run: JobRunner, fetchImpl: typeof fetch = fetch): Promise<void> {
  const jobs = plannedJobs(cron, at);
  if (env.COST_JOBS_QUEUE) {
    try {
      await env.COST_JOBS_QUEUE.sendBatch(jobs.map((body) => ({ body, contentType: 'json' as const })));
      return;
    } catch (error) {
      logger.error('[ops] Could not queue the cost jobs; running them inline', { cron, error: error instanceof Error ? error.message : String(error) });
    }
  }
  for (const job of jobs) await handleJob(job, MAX_ATTEMPTS, env, ctx, run, fetchImpl);
}

/** Queue consumer of COST_JOBS_QUEUE, and of its DLQ as the backstop. */
export async function consumeJobs(
  batch: { queue: string; messages: readonly QueueMessageLike<unknown>[] },
  env: JobsEnv,
  ctx: ExecutionContextLike | undefined,
  run: JobRunner,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const isDlq = /-dlq(-qa|-stage)?$/.test(batch.queue);
  for (const msg of batch.messages) {
    if (!isCostJob(msg.body)) {
      logger.error('[ops] Malformed cost job dropped', { id: msg.id, queue: batch.queue });
      msg.ack();
      continue;
    }
    if (isDlq) {
      flagJobFailure(env, ctx, msg.body, 'the job was dead-lettered', fetchImpl);
      await runProgress(env.COSTS_DB, msg.body)?.finish('failed', 'the job was dead-lettered');
      msg.ack();
      continue;
    }
    const verdict = await handleJob(msg.body, msg.attempts, env, ctx, run, fetchImpl);
    if (verdict === 'retry') msg.retry({ delaySeconds: backoffSeconds(msg.attempts) });
    else msg.ack();
  }
}
