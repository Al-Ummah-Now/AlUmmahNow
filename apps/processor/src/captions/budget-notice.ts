/**
 * One admin notice a day while caption jobs wait for the caption budget (hourly cron).
 *
 * A job that finds the day's caption budget spent waits quietly for the reset (job.ts
 * budgetWaitSeconds). It used to flag the admin on every waiting attempt: one report per job per
 * hour, 6,039 in 11 hours on production (2026-12-01) for one expected situation. Now the hourly
 * cron counts the jobs api-videos has in `waiting_budget` (SEARCH_DB caption_jobs) and keeps one
 * item per UTC day (`caption-budget:<day>`, the key the per-job reports used) up to date with that
 * count. When nothing waits, today's and yesterday's items are marked resolved.
 */
import type { Logger } from '@al-ummah/logger';
import { reportNeedsAction, resolveNeedsAction, type D1Database, type ErrorReporterEnv, type ExecutionContextLike } from '@al-ummah/shared-types';

export interface CaptionBudgetNoticeEnv extends ErrorReporterEnv {
  SEARCH_DB?: D1Database;
}

export const captionBudgetNoticeKey = (day: string) => `caption-budget:${day}`;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function runCaptionBudgetNotice(env: CaptionBudgetNoticeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now = Date.now()): Promise<{ waiting: number } | null> {
  if (!env.SEARCH_DB) return null;
  const today = utcDay(now);
  const yesterday = utcDay(now - 86_400_000);
  let row: { n: number | null; translate: number | null } | null;
  try {
    row = await env.SEARCH_DB.prepare("SELECT COUNT(*) AS n, SUM(kind = 'translate') AS translate FROM caption_jobs WHERE status = 'waiting_budget'").first();
  } catch (error) {
    logger.error('[Captions] Could not count jobs waiting for the caption budget', error);
    return null;
  }
  const waiting = Number(row?.n ?? 0);
  if (!waiting) {
    resolveNeedsAction(env, ctx, [captionBudgetNoticeKey(today), captionBudgetNoticeKey(yesterday)]);
    return { waiting: 0 };
  }
  const translate = Number(row?.translate ?? 0);
  const jobs = waiting === 1 ? '1 caption job waits' : `${waiting} caption jobs wait`;
  reportNeedsAction('processor', env, ctx, {
    key: captionBudgetNoticeKey(today),
    source: 'queue',
    title: "Today's caption budget is spent",
    message: `${jobs} for the caption budget to reset at 00:00 UTC (${translate} translation, ${waiting - translate} transcription). They resume on their own. Raise the monthly caption budget to run more each day.`,
    extra: { waiting, translate, transcribe: waiting - translate },
  });
  resolveNeedsAction(env, ctx, captionBudgetNoticeKey(yesterday));
  return { waiting };
}
