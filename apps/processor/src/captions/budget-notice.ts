/**
 * One admin notice a day while caption jobs wait for the caption budget (hourly cron).
 *
 * A job that finds the day's caption budget spent waits quietly for the reset (job.ts
 * budgetWaitSeconds). It used to flag the admin on every waiting attempt: one report per job per
 * hour, 6,039 in 11 hours on production (2026-12-01) for one expected situation. Now the hourly
 * cron counts the jobs that entered or refreshed `waiting_budget` today (SEARCH_DB caption_jobs)
 * and reports once per UTC day (`caption-budget:<day>`). The errors store deduplicates concurrent
 * reports and queue retries. When nothing waits on today's budget, its item is marked resolved.
 */
import type { Logger } from '@al-ummah/logger';
import { reportNeedsAction, resolveNeedsAction, type D1Database, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';

export interface CaptionBudgetNoticeEnv extends ErrorReporterEnv {
  SEARCH_DB?: D1Database;
  REPORTS_DB?: D1Database;
}

export const captionBudgetNoticeKey = (day: string) => `caption-budget:${day}`;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function runCaptionBudgetNotice(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<{ waiting: number } | null> {
  if (!env.SEARCH_DB) return null;
  const today = utcDay(now);
  const key = captionBudgetNoticeKey(today);
  const yesterday = utcDay(now - 86_400_000);
  let row: { n: number | null; translate: number | null } | null;
  try {
    // After midnight, some jobs still show yesterday's wait until their delayed message runs.
    row = await env.SEARCH_DB.prepare(
      "SELECT COUNT(*) AS n, SUM(kind = 'translate') AS translate FROM caption_jobs WHERE status = 'waiting_budget' AND updated_at >= ?",
    ).bind(`${today}T00:00:00.000Z`).first();
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return null;
  }
  const waiting = Number(row?.n ?? 0);
  if (!waiting) {
    resolveNeedsAction(env, ctx, [key, captionBudgetNoticeKey(yesterday)]);
    return { waiting: 0 };
  }
  resolveNeedsAction(env, ctx, captionBudgetNoticeKey(yesterday));
  try {
    const existing = await env.REPORTS_DB?.prepare('SELECT 1 FROM error_actions WHERE environment = ? AND item_key = ?')
      .bind(env.ENVIRONMENT ?? 'development', key).first();
    if (existing) return { waiting };
  } catch (error) {
    // The errors store still enforces one occurrence when this lookup fails.
    logger.warn('[Captions] Could not look up the daily caption budget notice', error);
  }
  const translate = Number(row?.translate ?? 0);
  const jobs = waiting === 1 ? '1 caption job waits' : `${waiting} caption jobs wait`;
  reportNeedsAction('processor', env, ctx, {
    key,
    source: 'queue',
    title: "Today's caption budget is spent",
    message: `${jobs} for the caption budget to reset at 00:00 UTC (${translate} translation, ${waiting - translate} transcription). They resume on their own. Raise the monthly caption budget to run more each day.`,
    extra: { waiting, translate, transcribe: waiting - translate },
  });
  return { waiting };
}
