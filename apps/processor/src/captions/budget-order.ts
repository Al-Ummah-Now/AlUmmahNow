/**
 * A person's jobs first, then oldest first: who may spend the caption budget now.
 *
 * People before bulk: a job someone started (origin `person`, shared-types CaptionJobOrigin) goes
 * before every automatic or imported one, and those may reserve only (1 - CAPTION_PERSON_RESERVE_SHARE)
 * of the period's cap (captionBudgetCap). A backlog of hundreds of imported translations used to take
 * the whole day's budget every day from the reset on, so a transcription a person started waited
 * behind it for days. Now
 * the person's job takes the first lane when the budget opens, and the reserved share keeps budget for
 * a person who asks later in the day. Nothing goes over the cap: the reserve is part of it.
 *
 * Without an order, every waiting job wakes after the reset and takes one step, so the day's
 * budget is spread over hundreds of jobs and no video finishes (an import of 1,178 translations:
 * 585 waiting, about 74 done a day, each a little further along). Here only the jobs of the
 * oldest videos in the queue spend, CAPTION_BUDGET_LANES at a time, so whole videos finish in the
 * order they were asked for.
 *
 * Fair cap: one job may take at most CAPTION_JOB_FAIR_SHARE of the period's cap; past that it goes
 * to the back of the line until the next period, so one very long video cannot hold the budget.
 * Its spend is counted in `ai_budget_daily` under `captions-job:<jobId>` (per UTC day, summed over
 * the month with no daily limit), next to the shared `captions` row.
 *
 * A job whose turn has not come waits CAPTION_TURN_WAIT_SECONDS (plus a spread) and asks again
 * while the budget lasts; once it is spent every job waits for the reset as before. The order is
 * best effort: when it cannot be read the job spends, it never stalls.
 */
import type { Logger } from '@al-ummah/logger';
import { AUTO_CAPTIONS_REQUESTER, CAPTION_PERSON_RESERVE_SHARE, captionJobOriginSql, captionJobRankSql, type CaptionJobOrigin, type D1Database } from '@al-ummah/shared-types';
import type { BudgetPeriod } from '../moderation/budget';

/** Jobs that may spend at once, oldest videos first */
export const CAPTION_BUDGET_LANES = 4;
/** The most of one period's cap a single job takes before the next in line goes ahead */
export const CAPTION_JOB_FAIR_SHARE = 0.25;
/** The share of each period's cap that only a person's jobs may use (automatic and imported jobs stop below it) */
export { CAPTION_PERSON_RESERVE_SHARE };
export const CAPTION_TURN_WAIT_SECONDS = 600;
export const CAPTION_TURN_WAIT_SPREAD_SECONDS = 600;
/** Statuses of jobs that will spend the budget (extracting and postprocessing do not) */
const SPENDING = ['queued', 'waiting_budget', 'transcribing', 'translating'] as const;
const JOB_FEATURE_PREFIX = 'captions-job:';

export const captionJobBudgetFeature = (jobId: string) => `${JOB_FEATURE_PREFIX}${jobId}`;

export const captionTurnWaitSeconds = (random: () => number = Math.random) => CAPTION_TURN_WAIT_SECONDS + Math.floor(random() * CAPTION_TURN_WAIT_SPREAD_SECONDS);

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The UTC days of the budget's period, as ai_budget_daily keys them: [from, to) */
function periodRange(now: number, period: BudgetPeriod): [string, string] {
  if (period === 'day') return [day(now), day(now + DAY_MS)];
  const d = new Date(now);
  return [day(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), day(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))];
}

/** Bulk work (automatic captions, the importer's translations): everything but a person's job. */
export const isBulkCaptionJob = (origin: CaptionJobOrigin) => origin !== 'person';

/** The cap a job may reserve up to: the whole cap for a person's job, less the person reserve for bulk ones. */
export function captionBudgetCap(capNeurons: number, bulk: boolean): number;
export function captionBudgetCap(capNeurons: number | null, bulk: boolean): number | null;
export function captionBudgetCap(capNeurons: number | null, bulk: boolean): number | null {
  return capNeurons === null || !bulk ? capNeurons : capNeurons * (1 - CAPTION_PERSON_RESERVE_SHARE);
}

/** The origin a message carries; an older message without one: automatic by its requester, else a person. */
export const payloadOrigin = (p: { origin?: CaptionJobOrigin; requestedBy: string }): CaptionJobOrigin =>
  p.origin ?? (p.requestedBy === AUTO_CAPTIONS_REQUESTER ? 'auto' : 'person');

export interface CaptionBudgetTurn {
  /** Whether the job may spend now */
  turn: boolean;
  /** Who started it, from its row (older rows are classified, captionJobOriginSql); the payload's when unreadable */
  origin: CaptionJobOrigin;
  /** Automatic or imported: reserves up to captionBudgetCap(cap, true) */
  bulk: boolean;
}

/** Whether this job may spend the caption budget now, and under which cap (see the file comment). */
export async function captionBudgetTurn(
  env: { SEARCH_DB?: D1Database; REPORTS_DB: D1Database },
  job: { jobId: string; origin?: CaptionJobOrigin; requestedBy: string },
  capNeurons: number | null,
  now: number,
  period: BudgetPeriod,
  logger: Pick<Logger, 'warn'>,
): Promise<CaptionBudgetTurn> {
  const jobId = job.jobId;
  let origin = payloadOrigin(job);
  const result = (turn: boolean): CaptionBudgetTurn => ({ turn, origin, bulk: isBulkCaptionJob(origin) });
  if (!env.SEARCH_DB) return result(true);
  try {
    // The row's origin wins: older messages of imported translations carry none
    const own = await env.SEARCH_DB.prepare(`SELECT status, ${captionJobOriginSql('j')} AS origin FROM caption_jobs j WHERE j.id = ?`)
      .bind(jobId)
      .first<{ status: string; origin: string }>();
    if (own?.origin === 'person' || own?.origin === 'auto' || own?.origin === 'import') origin = own.origin;
    if (capNeurons === null) return result(true);
    // Not (or no longer) a spending row: it spends as before (the progress report stops a cancelled job)
    if (!own || !(SPENDING as readonly string[]).includes(own.status)) return result(true);
    const [from, to] = periodRange(now, period);
    const spentShare = await env.REPORTS_DB.prepare(
      `SELECT feature FROM ai_budget_daily WHERE day >= ?1 AND day < ?2 AND feature LIKE '${JOB_FEATURE_PREFIX}%'
       GROUP BY feature HAVING SUM(reserved) >= ?3`,
    )
      .bind(from, to, capNeurons * CAPTION_JOB_FAIR_SHARE)
      .all<{ feature: string }>();
    const yielded = new Set((spentShare.results ?? []).map((r) => r.feature.slice(JOB_FEATURE_PREFIX.length)));
    // Queue order: a person's jobs first, then the video's first caption job (its translations come
    // after its transcription), then the job's own age
    const ahead = await env.SEARCH_DB.prepare(
      `SELECT j.id FROM caption_jobs j WHERE j.status IN (${SPENDING.map(() => '?').join(', ')})
       ORDER BY ${captionJobRankSql('j')}, (SELECT MIN(f.created_at) FROM caption_jobs f WHERE f.video_id = j.video_id), j.created_at, j.id
       LIMIT ?`,
    )
      .bind(...SPENDING, CAPTION_BUDGET_LANES + yielded.size)
      .all<{ id: string }>();
    const ids = (ahead.results ?? []).map((r) => r.id);
    const lanes = [...ids.filter((id) => !yielded.has(id)), ...ids.filter((id) => yielded.has(id))].slice(0, CAPTION_BUDGET_LANES);
    // Not in a lane (near the front or behind it): its turn has not come
    return result(lanes.includes(jobId));
  } catch (error) {
    logger.warn('[Captions] Could not read the caption queue order; the job spends without it', { jobId, error: error instanceof Error ? error.message : String(error) });
    return result(true);
  }
}

/** Counts a step's reserved cost against the job's fair share (never refused; the shared cap refuses). */
export async function recordCaptionJobSpend(db: D1Database, jobId: string, neurons: number, now: number, logger: Pick<Logger, 'warn'>): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO ai_budget_daily (day, feature, reserved) VALUES (?1, ?2, ?3) ON CONFLICT (day, feature) DO UPDATE SET reserved = reserved + excluded.reserved')
      .bind(day(now), captionJobBudgetFeature(jobId), neurons)
      .run();
  } catch (error) {
    logger.warn('[Captions] Could not count a job step against its fair share', { jobId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Days a job's fair-share row is kept: longer than any budget period (a month), so no live count loses a row */
export const CAPTION_JOB_SPEND_RETENTION_DAYS = 35;
const PURGE_BATCH = 500;
const PURGE_MAX_ROUNDS = 20;

/**
 * Daily (processor cron): deletes the per-job fair-share rows (`captions-job:<jobId>`) older than
 * CAPTION_JOB_SPEND_RETENTION_DAYS, PURGE_BATCH rows a statement and at most PURGE_MAX_ROUNDS a run,
 * by the primary key (day first), never the shared `captions` rows or other features. Idempotent:
 * a backlog left by the cap is taken on the next run. Throws on a failed statement (the cron reports it).
 */
export async function purgeCaptionJobSpendRows(
  db: D1Database,
  now: number,
  opts: { batchSize?: number; maxRounds?: number } = {},
): Promise<{ deleted: number; rounds: number; caughtUp: boolean; before: string }> {
  const batchSize = opts.batchSize ?? PURGE_BATCH;
  const maxRounds = opts.maxRounds ?? PURGE_MAX_ROUNDS;
  const before = day(now - CAPTION_JOB_SPEND_RETENTION_DAYS * DAY_MS);
  let deleted = 0;
  let rounds = 0;
  while (rounds < maxRounds) {
    rounds++;
    const result = await db
      .prepare(
        `DELETE FROM ai_budget_daily WHERE (day, feature) IN (
           SELECT day, feature FROM ai_budget_daily WHERE day < ?1 AND feature LIKE '${JOB_FEATURE_PREFIX}%' ORDER BY day, feature LIMIT ?2
         )`,
      )
      .bind(before, batchSize)
      .run();
    if (result.success === false) throw new Error(result.error ?? 'caption job spend purge failed');
    const n = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
    deleted += n;
    if (n < batchSize) return { deleted, rounds, caughtUp: true, before };
  }
  return { deleted, rounds, caughtUp: false, before };
}
