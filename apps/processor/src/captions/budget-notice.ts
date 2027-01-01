/**
 * One admin notice a day while caption jobs wait for the caption budget (hourly cron), with a
 * "Check again" Retry on the Errors page.
 *
 * A job that finds the day's caption budget spent waits quietly for the reset: its queue message is
 * sent again with a delay until the next 00:00 UTC (job.ts budgetWaitSeconds) and it logs info only.
 * It used to flag the admin on every waiting attempt: one report per job per hour, 6,039 in 11 hours
 * on production (2026-12-01) for one expected situation.
 *
 * The hourly cron counts the caption jobs in `waiting_budget` (SEARCH_DB caption_jobs, index
 * idx_caption_jobs_status, so only waiting rows are read):
 * - `today`: jobs that entered or refreshed the wait since today's reset;
 * - `waiting`: the whole backlog, including jobs that still carry yesterday's wait and wake within
 *   the hour after the reset (budgetWaitSeconds spreads them over BUDGET_RESET_SPREAD_SECONDS).
 * It reports once per UTC day (`caption-budget:<day>`) when `today` is not zero and the ledger
 * (ai_budget_daily) says the budget of the waiting jobs is spent, with the backlog and the reset time.
 * The rows alone never say that: a job that waits its turn behind older videos (budget-order.ts) is in
 * `waiting_budget` too, and refreshes it. On 2027-01-01 they made January's budget read as spent 17
 * minutes after the reset. While money is left, open items are resolved. Yesterday's item is resolved when today's appears or when nothing waits at all, so
 * the backlog stays on the Errors page through the wake-up hour after midnight.
 *
 * With "no daily limit" (caption settings budgetDailyShare null) the budget is the whole month's:
 * the same counts run against the UTC month (`caption-budget:<YYYY-MM>`, reset on the 1st). The
 * period and the budget are read live (budget-settings.ts), so an admin's change applies to the
 * waiting jobs at their next attempt.
 *
 * Retry ("Check again", POST /internal/captions/budget/check) counts again: resolved when nothing
 * waits or money is left, otherwise left open with the current backlog. It never starts a waiting job early. Each job's
 * delayed message is already queued, and a second message would run a second chain of the same job.
 */
import type { Logger } from '@al-ummah/logger';
import { captionJobRankSql, reportNeedsAction, resolveNeedsAction, type D1Database, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';
import { CAPTION_PERSON_RESERVE_SHARE, captionBudgetCap } from './budget-order';
import { isBudgetSpent, utcMonthStart, utcNextMonthStart, type BudgetPeriod } from '../moderation/budget';
import { liveCaptionBudget, type LiveBudget } from './budget-settings';

export interface CaptionBudgetNoticeEnv extends ErrorReporterEnv {
  SEARCH_DB?: D1Database;
  REPORTS_DB?: D1Database;
}

export const captionBudgetNoticeKey = (day: string) => `caption-budget:${day}`;
export const CAPTION_BUDGET_CHECK_PATH = '/internal/captions/budget/check';
const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const previousUtcMonth = (ms: number) => utcMonth(Date.parse(`${utcMonthStart(ms)}T00:00:00.000Z`) - DAY_MS);

/** The notice's item key for `now`'s budget period, and the previous period's. */
function noticeKeys(period: BudgetPeriod, now: number): { key: string; previous: string; stale: string[] } {
  const day = { key: captionBudgetNoticeKey(utcDay(now)), previous: captionBudgetNoticeKey(utcDay(now - DAY_MS)) };
  const month = { key: captionBudgetNoticeKey(utcMonth(now)), previous: captionBudgetNoticeKey(previousUtcMonth(now)) };
  // The admin may switch between the two: the other mode's open items are stale
  return period === 'month' ? { ...month, stale: [day.key, day.previous] } : { ...day, stale: [month.key, month.previous] };
}

export interface CaptionBudgetBacklog {
  /** Every caption job in waiting_budget */
  waiting: number;
  translate: number;
  transcribe: number;
  /** Jobs a person started (they go first, budget-order.ts); the rest are automatic or imported */
  people: number;
  /** Of those, jobs of bulk runs: after the ones started one at a time */
  bulk: number;
  /** Jobs that entered or refreshed the wait since the period's reset: no money left, or not their turn yet */
  today: number;
  /** The next budget reset (00:00 UTC; on the 1st when the budget is monthly only) */
  resetAt: string;
  period: BudgetPeriod;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * The next reset as UTC and US Eastern wall time ("00:00 UTC (7:00 PM ET)"); with `withDate`, the
 * day too ("00:00 UTC on 1 January (7:00 PM ET on 31 December)").
 */
export function describeReset(resetMs: number, withDate = false): string {
  // locale-format: machine (time-zone maths: the reset's hour and day in US Eastern; the text is built below)
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23', day: 'numeric', month: 'numeric' }).formatToParts(resetMs);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const hour = part('hour');
  const et = `${hour % 12 || 12}:00 ${hour < 12 ? 'AM' : 'PM'} ET`;
  if (!withDate) return `00:00 UTC (${et})`;
  const utc = new Date(resetMs);
  return `00:00 UTC on ${utc.getUTCDate()} ${MONTHS[utc.getUTCMonth()]} (${et} on ${part('day')} ${MONTHS[part('month') - 1]})`;
}

export async function countCaptionBudgetBacklog(db: D1Database, now: number, period: BudgetPeriod = 'day'): Promise<CaptionBudgetBacklog> {
  const midnight = period === 'month' ? `${utcMonthStart(now)}T00:00:00.000Z` : `${utcDay(now)}T00:00:00.000Z`;
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n, SUM(kind = 'translate') AS translate, SUM(${captionJobRankSql('caption_jobs')} < 2) AS people, SUM(${captionJobRankSql('caption_jobs')} = 1) AS bulk, SUM(updated_at >= ?) AS today
       FROM caption_jobs WHERE status = 'waiting_budget'`,
    )
    .bind(midnight)
    .first<{ n: number | null; translate: number | null; people: number | null; bulk: number | null; today: number | null }>();
  const waiting = Number(row?.n ?? 0);
  const translate = Number(row?.translate ?? 0);
  return {
    waiting,
    translate,
    transcribe: waiting - translate,
    people: Number(row?.people ?? 0),
    bulk: Number(row?.bulk ?? 0),
    today: Number(row?.today ?? 0),
    resetAt: period === 'month' ? `${utcNextMonthStart(now)}T00:00:00.000Z` : new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString(),
    period,
  };
}

/** What of the caption budget is spent: all of it, only the share automatic and imported jobs may use, or neither. */
export type CaptionBudgetSpent = 'all' | 'limited' | null;

/** What the ledger says is spent for the jobs that wait. Throws when the ledger cannot be read. */
async function spentForBacklog(env: CaptionBudgetNoticeEnv, budget: LiveBudget, backlog: CaptionBudgetBacklog, now: number): Promise<CaptionBudgetSpent> {
  const spent = (limited: boolean) => isBudgetSpent(env.REPORTS_DB!, captionBudgetCap(budget.capNeurons, limited), now, 'captions', budget.period);
  if (await spent(false)) return 'all';
  return backlog.waiting > backlog.people && (await spent(true)) ? 'limited' : null;
}

/** The item's text: the backlog, its kinds and when it resumes. */
export function captionBudgetMessage(b: CaptionBudgetBacklog, spent: CaptionBudgetSpent = 'all'): string {
  const jobs = b.waiting === 1 ? '1 caption job waits' : `${b.waiting} caption jobs wait`;
  const share = Math.round((1 - CAPTION_PERSON_RESERVE_SHARE) * 100);
  return `${jobs} for the caption budget (${b.translate} translation, ${b.transcribe} transcription). `
    + `Started by people: ${b.people} (${b.bulk} in bulk runs). Jobs started one at a time go first, then bulk runs, and automatic and imported jobs use at most ${share}% of the budget so the rest stays for people. `
    + (spent === 'limited' ? 'The rest of the budget is left for jobs people start, which still run. ' : '')
    + `The budget resets at ${describeReset(Date.parse(b.resetAt), b.period === 'month')}; waiting jobs resume on their own within the hour after it, as many as the ${b.period === 'month' ? 'monthly' : 'daily'} budget allows. `
    + 'A change to the caption budget in Captions & translation applies to the waiting jobs at their next attempt.';
}

export async function runCaptionBudgetNotice(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<{ waiting: number; today: number } | null> {
  if (!env.SEARCH_DB) return null;
  const budget = await liveCaptionBudget(env, now, logger);
  const { period } = budget;
  const { key, previous: yesterdayKey, stale } = noticeKeys(period, now);
  let backlog: CaptionBudgetBacklog;
  try {
    backlog = await countCaptionBudgetBacklog(env.SEARCH_DB, now, period);
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return null;
  }
  const { waiting, today } = backlog;
  if (!waiting) {
    resolveNeedsAction(env, ctx, [key, yesterdayKey]);
    return { waiting: 0, today: 0 };
  }
  // After the reset, the last period's jobs are waking: keep its item until this period's budget is spent too
  if (!today) return { waiting, today };
  if (!env.REPORTS_DB) return { waiting, today };
  let spent: CaptionBudgetSpent;
  try {
    spent = await spentForBacklog(env, budget, backlog, now);
  } catch (error) {
    // Never said without the ledger: the next hourly run reads it again
    logger.error('[Captions] Could not read whether the caption budget is spent', error);
    return null;
  }
  if (!spent) {
    // Money is left: the jobs wait their turn, and no notice is true any more
    resolveNeedsAction(env, ctx, [key, yesterdayKey, ...stale]);
    return { waiting, today };
  }
  resolveNeedsAction(env, ctx, [yesterdayKey, ...stale]);
  try {
    // A month's item closed while money was left must come back when it is spent; the errors store keeps a day's to one
    const existing = await env.REPORTS_DB.prepare(`SELECT 1 FROM error_actions WHERE environment = ? AND item_key = ?${period === 'month' ? " AND status <> 'resolved'" : ''}`)
      .bind(env.ENVIRONMENT ?? 'development', key).first();
    if (existing) return { waiting, today };
  } catch (error) {
    // The errors store still enforces one occurrence when this lookup fails.
    logger.warn('[Captions] Could not look up the daily caption budget notice', error);
  }
  reportNeedsAction('processor', env, ctx, {
    key,
    source: 'queue',
    title: `${period === 'month' ? "This month's" : "Today's"} caption budget${spent === 'limited' ? ' for automatic and imported jobs' : ''} is spent`,
    message: captionBudgetMessage(backlog, spent),
    extra: { waiting, translate: backlog.translate, transcribe: backlog.transcribe, people: backlog.people, bulk: backlog.bulk, waitingSinceReset: today, resetAt: backlog.resetAt },
    retry: { kind: 'service', service: 'processor', path: CAPTION_BUDGET_CHECK_PATH, body: period === 'month' ? { month: utcMonth(now) } : { day: utcDay(now) } },
    retryLabel: 'Check again',
  });
  return { waiting, today };
}

/**
 * The Errors page's "Check again" (POST /internal/captions/budget/check): 200 when nothing waits
 * or money is left (the item is resolved), 409 with the current backlog otherwise (the item stays open).
 */
export async function checkCaptionBudget(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<Response> {
  if (!env.SEARCH_DB) return Response.json({ error: 'SEARCH_DB not bound' }, { status: 503 });
  const budget = await liveCaptionBudget(env, now, logger);
  const { period } = budget;
  let backlog: CaptionBudgetBacklog;
  try {
    backlog = await countCaptionBudgetBacklog(env.SEARCH_DB, now, period);
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return Response.json({ error: 'Could not count the waiting jobs' }, { status: 503 });
  }
  if (!backlog.waiting) {
    const keys = noticeKeys(period, now);
    resolveNeedsAction(env, ctx, [keys.key, keys.previous]);
    return Response.json({ waiting: 0 });
  }
  if (env.REPORTS_DB) {
    let spent: CaptionBudgetSpent;
    try {
      spent = await spentForBacklog(env, budget, backlog, now);
    } catch (error) {
      logger.error('[Captions] Could not read whether the caption budget is spent', error);
      return Response.json({ error: 'Could not read the caption budget' }, { status: 503 });
    }
    if (!spent) {
      const keys = noticeKeys(period, now);
      resolveNeedsAction(env, ctx, [keys.key, keys.previous, ...keys.stale]);
      return Response.json({ waiting: backlog.waiting, spent: false });
    }
  }
  const jobs = backlog.waiting === 1 ? '1 caption job' : `${backlog.waiting} caption jobs`;
  return new Response(`Still waiting: ${jobs}; they resume after the reset at ${describeReset(Date.parse(backlog.resetAt), period === 'month')}`, { status: 409, headers: { 'Content-Type': 'text/plain' } });
}
