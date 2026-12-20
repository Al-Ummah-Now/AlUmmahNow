/**
 * Waking caption jobs that sleep until the caption budget's reset, when an admin adds budget.
 *
 * A job that finds the budget spent sends its next message again with a delay until the reset (up to
 * 12 h, job.ts budgetWaitSeconds). Nothing could wake it earlier: raising the budget in Captions &
 * translation left every waiting job asleep until the next 00:00 UTC (owner, 2026-12-20: "changing
 * the budget doesn't trigger jobs waiting for budget?").
 *
 * Sleeping: the job writes the message it will run next to `captions-work/<jobId>/waiting.json` with a
 * random `sleep` id, and its delayed message carries the same id (recordCaptionSleep).
 *
 * Waking (MessageType.CaptionBudgetResume, sent by api-videos when the caption settings add budget, or
 * by the Errors page's Retry): the waiting jobs in priority order, a person's transcriptions, then a
 * person's translations, then bulk runs in turn between creators, then automatic and imported jobs, at most CAPTION_RESUME_PAGE a round and only
 * while that job's budget (budget-order.ts captionBudgetCap) is not spent. Each is claimed by a
 * conditional write of its waiting file (etag), then its message is sent now. While sleepers are left
 * and the budget lasts, the next round follows in CAPTION_RESUME_ROUND_SECONDS; a job that still does
 * not fit simply sleeps again. Idempotent: a repeated round finds the woken files claimed.
 *
 * The old delayed message: when it comes back it claims the waiting file the same way
 * (claimCaptionSleep) before anything else, before any budget is reserved. Its file was claimed by the
 * wake, replaced by a newer sleep, or deleted with the job's work when it finished: it is a no-op.
 */
import type { Logger } from '@al-ummah/logger';
import {
  MessageType,
  captionJobOriginSql,
  captionWorkPrefix,
  reportNeedsAction,
  resolveNeedsAction,
  type CaptionBudgetResumePayload,
  type CaptionJobOrigin,
  type CaptionJobPayload,
  type CaptionTranslatePayload,
  type D1Database,
  type ErrorReporterEnv,
  type ExecutionContextLike,
} from '@al-ummah/shared-types';
import { isBudgetSpent } from '../moderation/budget';
import { captionBudgetCap, captionQueueLevelSql, isReserveLimited } from './budget-order';
import { liveBudget } from './budget-settings';

/** Jobs woken per round at most: a budget for a few jobs never floods the queue with hundreds */
export const CAPTION_RESUME_PAGE = 20;
/** Waiting rows looked at per round (in priority order; each costs a read of its waiting file) */
export const CAPTION_RESUME_SCAN = 100;
export const CAPTION_RESUME_ROUND_SECONDS = 600;
/** Rounds per resume at most (about 12 h at one every 10 minutes) */
export const CAPTION_RESUME_MAX_ROUNDS = 72;
/** The videos queue retries 3 times: the 4th attempt is the last */
const LAST_ATTEMPT = 4;
export const CAPTION_BUDGET_RESUME_PATH = '/internal/captions/budget/resume';
export const CAPTION_RESUME_NEEDS_ACTION_KEY = 'caption-budget-resume';
const CAPTIONS_FEATURE = 'captions';

export const captionWaitingKey = (jobId: string) => `${captionWorkPrefix(jobId)}waiting.json`;

interface StoredObject {
  text(): Promise<string>;
  etag?: string;
}
export interface SleepBucket {
  get(key: string): Promise<StoredObject | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<unknown>;
}

type SleepingMessage =
  | { type: MessageType.CaptionJob; payload: CaptionJobPayload }
  | { type: MessageType.CaptionTranslate; payload: CaptionTranslatePayload };

interface WaitingFile {
  sleep: string;
  type: MessageType.CaptionJob | MessageType.CaptionTranslate;
  payload: CaptionJobPayload | CaptionTranslatePayload;
  at: string;
  /** Set when a wake or the delayed message took it: nobody else runs this sleep */
  claimed?: string;
}

const JSON_TYPE = { httpMetadata: { contentType: 'application/json' } };

async function readWaiting(media: SleepBucket, jobId: string): Promise<{ file: WaitingFile; etag?: string } | null> {
  const object = await media.get(captionWaitingKey(jobId));
  if (!object) return null;
  try {
    return { file: JSON.parse(await object.text()) as WaitingFile, ...(object.etag ? { etag: object.etag } : {}) };
  } catch {
    return null;
  }
}

/** Claims the file for `by`, over exactly the copy read (etag): false when someone else changed it first. */
async function claim(media: SleepBucket, jobId: string, read: { file: WaitingFile; etag?: string }, by: string): Promise<boolean> {
  if (!read.etag) return false;
  const written = await media.put(captionWaitingKey(jobId), JSON.stringify({ ...read.file, claimed: by }), { ...JSON_TYPE, onlyIf: { etagMatches: read.etag } });
  return !!written;
}

/**
 * The job sleeps until the reset: records the message to run next and returns it with its `sleep` id,
 * to be sent with the delay. A later wake or this message itself claims it (whoever is first).
 */
export async function recordCaptionSleep<P extends CaptionJobPayload | CaptionTranslatePayload>(media: SleepBucket, type: SleepingMessage['type'], payload: P, now = Date.now()): Promise<P> {
  const sleep = crypto.randomUUID();
  const rest = { ...payload };
  delete rest.sleep;
  const file: WaitingFile = { sleep, type, payload: rest, at: new Date(now).toISOString() };
  await media.put(captionWaitingKey(payload.jobId), JSON.stringify(file), JSON_TYPE);
  return { ...rest, sleep };
}

/**
 * A delayed message of a sleeping job came back: it runs only if its sleep is still the job's and not
 * yet claimed (a wake sent the job on, it slept again since, or it finished and its work was deleted).
 */
export async function claimCaptionSleep(media: SleepBucket, jobId: string, sleep: string): Promise<boolean> {
  const read = await readWaiting(media, jobId);
  if (!read || read.file.sleep !== sleep || read.file.claimed) return false;
  return claim(media, jobId, read, `reset:${sleep}`);
}

export interface CaptionResumeEnv extends ErrorReporterEnv {
  REPORTS_DB: D1Database;
  SEARCH_DB?: D1Database;
  REVIEW_MEDIA?: SleepBucket;
  MESSAGE_QUEUE?: { send(message: unknown, options?: { delaySeconds?: number }): Promise<void> };
}

export interface CaptionResumeOutcome {
  woken: number;
  /** Jobs in waiting_budget when the round began (woken ones included: they leave it when they run) */
  waiting: number;
  /** Whether another round may find more sleepers the budget allows */
  more: boolean;
  /** Why it stopped early, when it did */
  stopped?: 'budget_spent' | 'nothing_waiting';
}

/** One round: wakes up to CAPTION_RESUME_PAGE sleeping jobs in priority order while their budget lasts. */
export async function resumeWaitingCaptionJobs(env: CaptionResumeEnv, logger: Pick<Logger, 'warn' | 'info'>, now = Date.now()): Promise<CaptionResumeOutcome> {
  if (!env.SEARCH_DB || !env.REVIEW_MEDIA || !env.MESSAGE_QUEUE) throw new Error('SEARCH_DB, REVIEW_MEDIA or MESSAGE_QUEUE not bound');
  const budget = await liveBudget(env, 'captions', { dailyBudgetUsd: 0 }, now, logger);
  const spent = async (limited: boolean) => isBudgetSpent(env.REPORTS_DB, captionBudgetCap(budget.capNeurons, limited), now, CAPTIONS_FEATURE, budget.period);
  const count = await env.SEARCH_DB.prepare("SELECT COUNT(*) AS n FROM caption_jobs WHERE status = 'waiting_budget'").first<{ n: number }>();
  const total = Number(count?.n ?? 0);
  if (await spent(false)) return { woken: 0, waiting: total, more: false, stopped: 'budget_spent' };
  const limitedOpen = !(await spent(true));
  // The queue's levels (budget-order.ts), transcriptions before translations in each, oldest first
  const rows = await env.SEARCH_DB.prepare(
    `SELECT j.id, ${captionJobOriginSql('j')} AS origin FROM caption_jobs j WHERE j.status = 'waiting_budget'
     ORDER BY ${captionQueueLevelSql('j')}, CASE j.kind WHEN 'transcribe' THEN 0 ELSE 1 END, j.created_at, j.id
     LIMIT ?`,
  )
    .bind(CAPTION_RESUME_SCAN)
    .all<{ id: string; origin: CaptionJobOrigin }>();
  const waiting = rows.results ?? [];
  if (!waiting.length) return { woken: 0, waiting: total, more: false, stopped: 'nothing_waiting' };
  const by = `wake:${crypto.randomUUID()}`;
  let woken = 0;
  let sleepersLeft = false;
  for (const row of waiting) {
    // The last level: once one of its jobs meets its spent share, every later one would too
    if (isReserveLimited(row.origin) && !limitedOpen) {
      logger.info('[Captions] Woke caption jobs waiting for the budget; the share of automatic and imported jobs is spent', { woken });
      return { woken, waiting: total, more: false, ...(woken ? {} : { stopped: 'budget_spent' as const }) };
    }
    const read = await readWaiting(env.REVIEW_MEDIA, row.id);
    // No file: awake (waiting its turn, re-asking within minutes) or from before sleeps were recorded
    if (!read || read.file.claimed) continue;
    if (woken >= CAPTION_RESUME_PAGE) {
      sleepersLeft = true;
      break;
    }
    if (!(await claim(env.REVIEW_MEDIA, row.id, read, by))) continue;
    const payload = { ...read.file.payload };
    delete payload.sleep;
    await env.MESSAGE_QUEUE.send({ id: crypto.randomUUID(), type: read.file.type, payload, timestamp: now });
    woken++;
  }
  logger.info('[Captions] Woke caption jobs waiting for the budget', { woken, sleepersLeft });
  return { woken, waiting: total, more: sleepersLeft || waiting.length === CAPTION_RESUME_SCAN };
}

/**
 * Writes a round's counts to the save's wake (search caption_budget_resumes, api-videos
 * saveCaptionSettingsAndResume): the admin's save notice shows them. Never fails the round.
 */
export async function recordCaptionResumeRound(
  env: Pick<CaptionResumeEnv, 'SEARCH_DB'>,
  runId: string | undefined,
  update: { state: 'running' | 'done' | 'failed'; woken?: number; stillWaiting?: number },
  logger: Pick<Logger, 'warn'>,
  now = Date.now(),
): Promise<void> {
  if (!runId || !env.SEARCH_DB) return;
  try {
    await env.SEARCH_DB.prepare(
      `UPDATE caption_budget_resumes SET state = ?, started = started + ?, still_waiting = COALESCE(?, still_waiting),
       rounds = rounds + ?, updated_at = ? WHERE id = ?`,
    )
      .bind(update.state, update.woken ?? 0, update.stillWaiting ?? null, update.state === 'failed' ? 0 : 1, new Date(now).toISOString(), runId)
      .run();
  } catch (error) {
    logger.warn('[Captions] Could not record the wake round', { runId, error: error instanceof Error ? error.message : String(error) });
  }
}

export function isCaptionBudgetResumeMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.CaptionBudgetResume;
}

export const captionBudgetResumeMessage = (payload: CaptionBudgetResumePayload, now = Date.now()) => ({ id: crypto.randomUUID(), type: MessageType.CaptionBudgetResume, payload, timestamp: now });

export interface CaptionResumeQueueMessage {
  body?: { id?: string; type?: unknown; payload?: CaptionBudgetResumePayload } | null;
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** The videos queue's resume messages: one round each, the next round queued while it may wake more. */
export async function processCaptionBudgetResumeMessages(messages: CaptionResumeQueueMessage[], env: CaptionResumeEnv, ctx: ExecutionContextLike | undefined, logger: Logger, now: () => number = Date.now): Promise<void> {
  for (const message of messages) {
    const p = message.body?.payload;
    const startedAt = Date.now();
    const round = Number.isInteger(p?.round) && (p?.round ?? 0) >= 0 ? (p!.round as number) : 0;
    try {
      const outcome = await resumeWaitingCaptionJobs(env, logger, now());
      const next = outcome.more && round + 1 < CAPTION_RESUME_MAX_ROUNDS;
      if (next) {
        await env.MESSAGE_QUEUE!.send(
          captionBudgetResumeMessage({ reason: p?.reason === 'retry' ? 'retry' : 'settings', round: round + 1, requestedAt: p?.requestedAt ?? new Date(now()).toISOString(), ...(p?.runId ? { runId: p.runId } : {}) }, now()),
          { delaySeconds: CAPTION_RESUME_ROUND_SECONDS },
        );
      }
      await recordCaptionResumeRound(env, p?.runId, { state: next ? 'running' : 'done', woken: outcome.woken, stillWaiting: Math.max(0, outcome.waiting - outcome.woken) }, logger, now());
      resolveNeedsAction(env, ctx, CAPTION_RESUME_NEEDS_ACTION_KEY);
      logger.job({ job: 'caption-budget-resume', outcome: 'ok', durationMs: Date.now() - startedAt, round, woken: outcome.woken, more: outcome.more, ...(outcome.stopped ? { stopped: outcome.stopped } : {}) });
      message.ack();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const attempts = message.attempts ?? 1;
      if (attempts < LAST_ATTEMPT) {
        logger.warn('[Captions] Waking waiting caption jobs failed; retrying', { attempts, reason });
        message.retry({ delaySeconds: 60 * 2 ** (attempts - 1) });
        continue;
      }
      // Nothing is lost: the jobs still wake at the reset. The admin can wake them now with Retry.
      logger.error('[Captions] Waking waiting caption jobs gave up', { attempts, reason });
      await recordCaptionResumeRound(env, p?.runId, { state: 'failed' }, logger, now());
      reportNeedsAction('processor', env, ctx, {
        key: CAPTION_RESUME_NEEDS_ACTION_KEY,
        source: 'queue',
        title: 'Waiting caption jobs could not be woken',
        message: `The caption budget grew, but the jobs waiting for it could not be sent on (${reason.slice(0, 200)}). They still run after the budget's reset; Retry wakes them now.`,
        retry: { kind: 'service', service: 'processor', path: CAPTION_BUDGET_RESUME_PATH, body: {} },
        retryLabel: 'Retry',
      });
      message.ack();
    }
  }
}

/** The Errors page's Retry (POST CAPTION_BUDGET_RESUME_PATH): queues a resume, 202. */
export async function requestCaptionBudgetResume(env: CaptionResumeEnv, now = Date.now()): Promise<Response> {
  if (!env.MESSAGE_QUEUE) return Response.json({ error: 'MESSAGE_QUEUE not bound' }, { status: 503 });
  await env.MESSAGE_QUEUE.send(captionBudgetResumeMessage({ reason: 'retry', round: 0, requestedAt: new Date(now).toISOString() }, now));
  return Response.json({ queued: true }, { status: 202 });
}
