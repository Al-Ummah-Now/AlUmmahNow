/**
 * "Retry all" of a needs-action cause (#2198). One notice per cause on the Errors page, one Retry:
 *
 *   admin    → POST /api/errors/causes/retry → the cause's open items the admin may retry are marked
 *              `retrying` and one message goes on the errors queue (ERRORS_QUEUE, this Worker)
 *   consumer → runs the registered retry of up to CAUSE_RETRY_BATCH of them (errors-actions.ts
 *              runRetry, each recorded on its item and in the group's activity), then queues the next
 *              step until none is left. Idempotent: a redelivery skips items attempted since the run
 *              started, and every retry handler checks the item's state first.
 *            → throws → retried with the ingest queue's backoff (10 s … 5 min), then the errors DLQ
 *            → fails in the DLQ → the items go back to open with the reason, and a needs-action item
 *              "Retry all did not finish" flags the admin with a Retry that queues the run again.
 *
 * Without a queue (local dev, tests) the whole run is done inline.
 */
import { newErrorRef, scrubEvent, type ErrorEventInput } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { logger } from './logger';
import { parseRetry, runRetry } from './errors-actions';
import type { NeedsActionRetry } from '@al-ummah/shared-types';
import { backfillCauseKeys, markItemsRetrying, nextRetryingItems, recordActionAttempt, releaseRetryingItems, retryableCauseItems, type Actor } from './errors-store';

/** Items one queue delivery retries (each is a subrequest at most; well under the Worker limits). */
export const CAUSE_RETRY_BATCH = 20;

export interface CauseRetryMessage {
  v: 1;
  kind: 'cause-retry';
  groupId: string;
  cause: string | null;
  /** When the run started: items attempted since are done */
  startedAt: string;
  actor: Actor;
}

export function isCauseRetryMessage(body: unknown): body is CauseRetryMessage {
  const b = body as Partial<CauseRetryMessage> | null;
  return (
    !!b && b.v === 1 && b.kind === 'cause-retry' && typeof b.groupId === 'string' && /^eg_[0-9a-f]{16}$/.test(b.groupId) &&
    (b.cause === null || (typeof b.cause === 'string' && /^ec_[0-9a-f]{16}$/.test(b.cause))) &&
    typeof b.startedAt === 'string' && Number.isFinite(Date.parse(b.startedAt)) && !!b.actor && typeof b.actor.id === 'string'
  );
}

/**
 * Starts a Retry all: marks the cause's open items with a Retry that `allowed` accepts (the admin's
 * permissions for each spec) and queues the run. Returns how many items it queued; 0 queues nothing.
 */
export async function queueCauseRetry(
  env: AdminBindings,
  groupId: string,
  cause: string | null,
  actor: Actor,
  allowed: (spec: NeedsActionRetry) => boolean,
  now = new Date(),
): Promise<{ queued: number; skipped: number }> {
  // Rows from before migration 0059 get their cause first, so the run finds every item of it
  await backfillCauseKeys(env.REPORTS_DB, 2000, groupId);
  const candidates = await retryableCauseItems(env.REPORTS_DB, groupId, cause);
  const ids = candidates.filter((c) => {
    const spec = parseRetry(c.retry_json);
    return !!spec && allowed(spec);
  }).map((c) => c.id);
  const skipped = candidates.length - ids.length;
  if (!ids.length) return { queued: 0, skipped };
  const queued = await markItemsRetrying(env.REPORTS_DB, ids, actor, now);
  if (queued) {
    try {
      await enqueueCauseRetry(env, { v: 1, kind: 'cause-retry', groupId, cause, startedAt: now.toISOString(), actor });
    } catch (error) {
      // Not queued: the items go back to open with why, so nothing sits in "retrying" for nobody
      await releaseRetryingItems(env.REPORTS_DB, groupId, cause, 'Could not queue Retry all', new Date());
      throw error;
    }
  }
  return { queued, skipped };
}

/** Queues a run (or runs it inline without a queue). */
export async function enqueueCauseRetry(env: AdminBindings, msg: CauseRetryMessage): Promise<'queued' | 'done'> {
  if (env.ERRORS_QUEUE) {
    await env.ERRORS_QUEUE.send(msg, { contentType: 'json' });
    return 'queued';
  }
  while ((await runCauseRetryStep(env, msg)).more);
  return 'done';
}

/** One step of a run: retries the next batch; `more` when items are left for the next step. */
export async function runCauseRetryStep(env: AdminBindings, msg: CauseRetryMessage, now = () => new Date()): Promise<{ attempted: number; more: boolean }> {
  const db = env.REPORTS_DB;
  const items = await nextRetryingItems(db, msg.groupId, msg.cause, msg.startedAt, CAUSE_RETRY_BATCH + 1);
  const batch = items.slice(0, CAUSE_RETRY_BATCH);
  for (const item of batch) {
    const at = now();
    const outcome = await runRetry(env, parseRetry(item.retry_json), `${msg.startedAt}:${item.id}`);
    // A handler that answers "retrying" (resolved when its own work ends) leaves the item retrying; the
    // run still counts it as attempted (last_attempt_at is now after startedAt)
    await recordActionAttempt(db, item, { status: outcome.status, result: outcome.result }, msg.actor, at);
  }
  return { attempted: batch.length, more: items.length > CAUSE_RETRY_BATCH };
}

/** The errors queue's consumer of a run message. Returns how the message ended. */
export async function consumeCauseRetry(env: AdminBindings, msg: CauseRetryMessage, deadLetter: boolean): Promise<'done' | 'continued'> {
  try {
    const step = await runCauseRetryStep(env, msg);
    if (step.more) {
      await enqueueCauseRetry(env, msg);
      return 'continued';
    }
    logger.info('[Errors] Retry all finished', { groupId: msg.groupId, cause: msg.cause });
    return 'done';
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!deadLetter) throw error;
    // Gave up: the admin sees the items open again and a notice with a Retry for the run
    logger.error('[Errors] Retry all gave up', { groupId: msg.groupId, cause: msg.cause, error: reason });
    await releaseRetryingItems(env.REPORTS_DB, msg.groupId, msg.cause, `Retry all did not finish: ${reason}`, new Date()).catch(() => 0);
    await flagCauseRetryFailure(env, msg, reason);
    return 'done';
  }
}

export const causeRetryItemKey = (groupId: string, cause: string | null) => `errors-retry-all:${groupId}:${cause ?? 'none'}`;

/** The needs-action item of a Retry all run that gave up, with a Retry that queues the run again. */
export function causeRetryFailureEvent(msg: Pick<CauseRetryMessage, 'groupId' | 'cause'>, reason: string, environment: string | undefined, now = new Date()): ErrorEventInput | null {
  return scrubEvent({
    app: 'admin-api',
    kind: 'action',
    ref: newErrorRef(),
    message: `Retry all did not finish: ${reason}`.slice(0, 500),
    environment,
    occurredAt: now.toISOString(),
    action: {
      key: causeRetryItemKey(msg.groupId, msg.cause),
      source: 'queue',
      title: 'Retry all did not finish',
      itemType: 'error-group',
      itemId: msg.groupId,
      itemUrl: `/errors/${msg.groupId}${msg.cause ? `?cause=${msg.cause}` : ''}`,
      retry: { kind: 'builtin', handler: 'errors-retry-cause', args: { groupId: msg.groupId, cause: msg.cause ?? '' } },
      retryLabel: 'Retry all again',
    },
  });
}

async function flagCauseRetryFailure(env: AdminBindings, msg: CauseRetryMessage, reason: string): Promise<void> {
  const event = causeRetryFailureEvent(msg, reason, env.ENVIRONMENT);
  if (!event) return;
  try {
    const { ingestErrorEvents } = await import('./errors-store');
    await ingestErrorEvents(env.REPORTS_DB, [event], { now: new Date(), environment: env.ENVIRONMENT || 'development', trustedRetry: true });
  } catch (error) {
    logger.error('[Errors] Could not flag a Retry all that gave up', { groupId: msg.groupId, error: error instanceof Error ? error.message : String(error) });
  }
}
