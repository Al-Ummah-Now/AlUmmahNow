/**
 * "Retry all" of a needs-action cause (#2198). One notice per cause on the Errors page, one Retry:
 *
 *   admin    → POST /api/errors/causes/retry → the cause's open items the admin may retry are marked
 *              `retrying` with the run's id, and one message (run id, the admin, their roles) goes on
 *              the errors queue (ERRORS_QUEUE, this Worker)
 *   consumer → runs the registered retry of up to CAUSE_RETRY_BATCH of the run's items (errors-actions.ts
 *              runRetry, each recorded on its item and in the group's activity), then queues the next
 *              step until none is left. Only the items the run was started with: items that joined the
 *              cause later wait for their own Retry. Each item's permissions are checked again before it
 *              runs; one the admin may not retry is skipped and recorded. Idempotent: a redelivery skips
 *              items attempted since the run started, and every retry handler checks the item's state first.
 *            → throws → retried with the ingest queue's backoff (10 s … 5 min), then the errors DLQ
 *            → fails in the DLQ → the items go back to open with the reason, and a needs-action item
 *              "Retry all did not finish" flags the admin with a Retry that queues the run again.
 *
 * Without a queue (local dev, tests) the whole run is done inline.
 */
import { isChildSafetyErrorKey, newErrorRef, scrubEvent, type ErrorEventInput } from '@al-ummah/shared-types';
import type { AdminBindings } from '../base/types';
import { logger } from './logger';
import { mayRetry, parseRetry, runRetry, type RetryCaller } from './errors-actions';
import {
  backfillCauseKeys,
  getErrorGroup,
  ingestErrorEvents,
  isChildSafetyGroup,
  markItemsRetrying,
  nextRetryingItems,
  recordActionAttempt,
  releaseRetryingItems,
  retryableCauseItems,
  type Actor,
} from './errors-store';

/** Items one queue delivery retries (each is a subrequest at most; well under the Worker limits). */
export const CAUSE_RETRY_BATCH = 20;

export interface CauseRetryMessage {
  v: 1;
  kind: 'cause-retry';
  groupId: string;
  cause: string | null;
  /** The run: only items marked with it are retried */
  runId: string;
  /** When the run started: items attempted since are done */
  startedAt: string;
  actor: Actor;
  /** The admin's roles when they started it: each item's Retry permissions are checked against them */
  roles: string[];
  /** Whether the admin sees child safety items (super admin) */
  childSafety: boolean;
}

const RUN_ID = /^rr_[0-9a-f]{16}$/;
const newRunId = () => `rr_${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

export function isCauseRetryMessage(body: unknown): body is CauseRetryMessage {
  const b = body as Partial<CauseRetryMessage> | null;
  return (
    !!b && b.v === 1 && b.kind === 'cause-retry' && typeof b.groupId === 'string' && /^eg_[0-9a-f]{16}$/.test(b.groupId) &&
    (b.cause === null || (typeof b.cause === 'string' && /^ec_[0-9a-f]{16}$/.test(b.cause))) &&
    typeof b.runId === 'string' && RUN_ID.test(b.runId) &&
    typeof b.startedAt === 'string' && Number.isFinite(Date.parse(b.startedAt)) && !!b.actor && typeof b.actor.id === 'string' &&
    Array.isArray(b.roles) && b.roles.every((r) => typeof r === 'string') && typeof b.childSafety === 'boolean'
  );
}

/**
 * Starts a Retry all as `caller`: on a group they may see (child safety groups: super admins only),
 * marks the cause's open items whose Retry they may use with a new run and queues it. Returns how many
 * items it queued (0 queues nothing), or `missing` when the group is not theirs to touch ('hidden') or
 * no longer exists ('gone').
 */
export async function queueCauseRetry(
  env: AdminBindings,
  groupId: string,
  cause: string | null,
  caller: RetryCaller,
  now = new Date(),
): Promise<{ queued: number; skipped: number; missing?: 'hidden' | 'gone' }> {
  const db = env.REPORTS_DB;
  if (!(await getErrorGroup(db, groupId, caller.childSafety))) {
    return { queued: 0, skipped: 0, missing: (await getErrorGroup(db, groupId, true)) ? 'hidden' : 'gone' };
  }
  // Rows from before migration 0059 get their cause first, so the run finds every item of it
  await backfillCauseKeys(db, 2000, groupId);
  const candidates = await retryableCauseItems(db, groupId, cause);
  const ids = candidates.filter((c) => mayRetry(caller.roles, parseRetry(c.retry_json))).map((c) => c.id);
  const skipped = candidates.length - ids.length;
  if (!ids.length) return { queued: 0, skipped };
  const runId = newRunId();
  const queued = await markItemsRetrying(db, ids, caller.actor, now, runId);
  if (queued) {
    try {
      await enqueueCauseRetry(env, {
        v: 1, kind: 'cause-retry', groupId, cause, runId, startedAt: now.toISOString(), actor: caller.actor, roles: [...caller.roles], childSafety: caller.childSafety,
      });
    } catch (error) {
      // Not queued: the items go back to open with why, so nothing sits in "retrying" for nobody
      await releaseRetryingItems(db, runId, 'Could not queue Retry all', new Date());
      throw error;
    }
  }
  return { queued, skipped };
}

/** Why a run does not retry an item it was started with, or null when it may. */
function refusal(msg: CauseRetryMessage, item: { item_key: string; retry_json: string | null }): string | null {
  if (!msg.childSafety && isChildSafetyErrorKey(item.item_key)) return 'Skipped by Retry all: child safety items are retried by a super admin';
  if (!mayRetry(msg.roles, parseRetry(item.retry_json))) return 'Skipped by Retry all: its Retry needs a permission the admin who started the run does not have';
  return null;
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
  const items = await nextRetryingItems(db, msg.runId, msg.startedAt, CAUSE_RETRY_BATCH + 1);
  const batch = items.slice(0, CAUSE_RETRY_BATCH);
  const caller: RetryCaller = { actor: msg.actor, roles: msg.roles, childSafety: msg.childSafety };
  for (const item of batch) {
    const at = now();
    const refused = refusal(msg, item);
    if (refused) {
      // Back to open, attempt time set (so the run moves on), and in the group's activity
      logger.warn('[Errors] Retry all skipped an item', { groupId: msg.groupId, item: item.id, runId: msg.runId, by: msg.actor.id });
      await recordActionAttempt(db, item, { status: 'open', result: refused }, msg.actor, at, 'item');
      continue;
    }
    const outcome = await runRetry(env, parseRetry(item.retry_json), `${msg.startedAt}:${item.id}`, caller);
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
    await releaseRetryingItems(env.REPORTS_DB, msg.runId, `Retry all did not finish: ${reason}`, new Date()).catch(() => 0);
    await flagCauseRetryFailure(env, msg, reason);
    return 'done';
  }
}

/**
 * The flag's item key. On a child safety group it is a child safety key too, so only super admins see
 * the flag (and its group), as they alone see the group it retries.
 */
export const causeRetryItemKey = (groupId: string, cause: string | null, childSafety = false) =>
  `${childSafety ? 'child-safety-' : ''}errors-retry-all:${groupId}:${cause ?? 'none'}`;

/** The needs-action item of a Retry all run that gave up, with a Retry that queues the run again. */
export function causeRetryFailureEvent(
  msg: Pick<CauseRetryMessage, 'groupId' | 'cause'>,
  reason: string,
  environment: string | undefined,
  now = new Date(),
  childSafety = false,
): ErrorEventInput | null {
  return scrubEvent({
    app: 'admin-api',
    kind: 'action',
    ref: newErrorRef(),
    message: `Retry all did not finish: ${reason}`.slice(0, 500),
    environment,
    occurredAt: now.toISOString(),
    action: {
      key: causeRetryItemKey(msg.groupId, msg.cause, childSafety),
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
  try {
    const childSafety = await isChildSafetyGroup(env.REPORTS_DB, msg.groupId);
    const event = causeRetryFailureEvent(msg, reason, env.ENVIRONMENT, new Date(), childSafety);
    if (!event) return;
    await ingestErrorEvents(env.REPORTS_DB, [event], { now: new Date(), environment: env.ENVIRONMENT || 'development', trustedRetry: true });
  } catch (error) {
    logger.error('[Errors] Could not flag a Retry all that gave up', { groupId: msg.groupId, error: error instanceof Error ? error.message : String(error) });
  }
}
