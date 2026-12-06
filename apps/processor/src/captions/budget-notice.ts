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
 * - `today`: jobs that entered or refreshed the wait since today's reset, i.e. today's budget is spent;
 * - `waiting`: the whole backlog, including jobs that still carry yesterday's wait and wake within
 *   the hour after the reset (budgetWaitSeconds spreads them over BUDGET_RESET_SPREAD_SECONDS).
 * It reports once per UTC day (`caption-budget:<day>`) when `today` is not zero, with the backlog and
 * the reset time. Yesterday's item is resolved when today's appears or when nothing waits at all, so
 * the backlog stays on the Errors page through the wake-up hour after midnight.
 *
 * Retry ("Check again", POST /internal/captions/budget/check) counts again: resolved when nothing
 * waits, otherwise left open with the current backlog. It never starts a waiting job early. Each job's
 * delayed message is already queued, and a second message would run a second chain of the same job.
 */
import type { Logger } from '@al-ummah/logger';
import { reportNeedsAction, resolveNeedsAction, type D1Database, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';

export interface CaptionBudgetNoticeEnv extends ErrorReporterEnv {
  SEARCH_DB?: D1Database;
  REPORTS_DB?: D1Database;
}

export const captionBudgetNoticeKey = (day: string) => `caption-budget:${day}`;
export const CAPTION_BUDGET_CHECK_PATH = '/internal/captions/budget/check';
const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface CaptionBudgetBacklog {
  /** Every caption job in waiting_budget */
  waiting: number;
  translate: number;
  transcribe: number;
  /** Jobs that entered or refreshed the wait since today's reset (today's budget is spent) */
  today: number;
  /** The next budget reset (00:00 UTC) */
  resetAt: string;
}

/** The next reset as UTC and US Eastern wall time ("00:00 UTC (7:00 PM ET)"). */
export function describeReset(resetMs: number): string {
  // locale-format: machine (time-zone maths: the reset's hour in US Eastern, 19 or 20; the text is built below)
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(resetMs));
  return `00:00 UTC (${hour % 12 || 12}:00 ${hour < 12 ? 'AM' : 'PM'} ET)`;
}

export async function countCaptionBudgetBacklog(db: D1Database, now: number): Promise<CaptionBudgetBacklog> {
  const midnight = `${utcDay(now)}T00:00:00.000Z`;
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n, SUM(kind = 'translate') AS translate, SUM(updated_at >= ?) AS today FROM caption_jobs WHERE status = 'waiting_budget'",
    )
    .bind(midnight)
    .first<{ n: number | null; translate: number | null; today: number | null }>();
  const waiting = Number(row?.n ?? 0);
  const translate = Number(row?.translate ?? 0);
  return {
    waiting,
    translate,
    transcribe: waiting - translate,
    today: Number(row?.today ?? 0),
    resetAt: new Date((Math.floor(now / DAY_MS) + 1) * DAY_MS).toISOString(),
  };
}

/** The item's text: the backlog, its kinds and when it resumes. */
export function captionBudgetMessage(b: CaptionBudgetBacklog): string {
  const jobs = b.waiting === 1 ? '1 caption job waits' : `${b.waiting} caption jobs wait`;
  return `${jobs} for the caption budget (${b.translate} translation, ${b.transcribe} transcription). `
    + `The budget resets at ${describeReset(Date.parse(b.resetAt))}; waiting jobs resume on their own within the hour after it, as many as the daily budget allows. `
    + 'A job keeps the daily budget it was queued with; a higher monthly budget applies to jobs queued after the change.';
}

export async function runCaptionBudgetNotice(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<{ waiting: number; today: number } | null> {
  if (!env.SEARCH_DB) return null;
  const key = captionBudgetNoticeKey(utcDay(now));
  const yesterdayKey = captionBudgetNoticeKey(utcDay(now - DAY_MS));
  let backlog: CaptionBudgetBacklog;
  try {
    backlog = await countCaptionBudgetBacklog(env.SEARCH_DB, now);
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return null;
  }
  const { waiting, today } = backlog;
  if (!waiting) {
    resolveNeedsAction(env, ctx, [key, yesterdayKey]);
    return { waiting: 0, today: 0 };
  }
  // After the reset, yesterday's jobs are waking: keep yesterday's item until today's budget is spent too
  if (!today) return { waiting, today };
  resolveNeedsAction(env, ctx, yesterdayKey);
  try {
    const existing = await env.REPORTS_DB?.prepare('SELECT 1 FROM error_actions WHERE environment = ? AND item_key = ?')
      .bind(env.ENVIRONMENT ?? 'development', key).first();
    if (existing) return { waiting, today };
  } catch (error) {
    // The errors store still enforces one occurrence when this lookup fails.
    logger.warn('[Captions] Could not look up the daily caption budget notice', error);
  }
  reportNeedsAction('processor', env, ctx, {
    key,
    source: 'queue',
    title: "Today's caption budget is spent",
    message: captionBudgetMessage(backlog),
    extra: { waiting, translate: backlog.translate, transcribe: backlog.transcribe, waitingSinceReset: today, resetAt: backlog.resetAt },
    retry: { kind: 'service', service: 'processor', path: CAPTION_BUDGET_CHECK_PATH, body: { day: utcDay(now) } },
    retryLabel: 'Check again',
  });
  return { waiting, today };
}

/**
 * The Errors page's "Check again" (POST /internal/captions/budget/check): 200 when nothing waits
 * (the item is resolved), 409 with the current backlog otherwise (the item stays open).
 */
export async function checkCaptionBudget(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<Response> {
  if (!env.SEARCH_DB) return Response.json({ error: 'SEARCH_DB not bound' }, { status: 503 });
  let backlog: CaptionBudgetBacklog;
  try {
    backlog = await countCaptionBudgetBacklog(env.SEARCH_DB, now);
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return Response.json({ error: 'Could not count the waiting jobs' }, { status: 503 });
  }
  if (!backlog.waiting) {
    resolveNeedsAction(env, ctx, [captionBudgetNoticeKey(utcDay(now)), captionBudgetNoticeKey(utcDay(now - DAY_MS))]);
    return Response.json({ waiting: 0 });
  }
  const jobs = backlog.waiting === 1 ? '1 caption job' : `${backlog.waiting} caption jobs`;
  return new Response(`Still waiting: ${jobs}; they resume after the reset at ${describeReset(Date.parse(backlog.resetAt))}`, { status: 409, headers: { 'Content-Type': 'text/plain' } });
}
