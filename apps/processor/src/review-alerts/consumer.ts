/**
 * Review alerts consumer (#1265, wiki AUN-ADMIN-NATIVE "Alerts and the 5-minute target").
 *
 * Queue `al-ummah-now-review-alerts[-stage|-qa]`, batch size 1, 1 s timeout, DLQ. Review runs in
 * production only (VIDEO_REVIEW_ALLOWED), so on QA and stage nothing sends here.
 *
 *   held      → row + alert the on-call reviewers, schedule escalate 1 and 2
 *   escalate  → unless claimed or decided: step 1 every reviewer in the rota, step 2 seniors + owners
 *   opened    → measured
 *   claimed   → measured; silent "clear" to every other alerted device
 *   decided   → measured; silent "clear" to every alerted device; whoever claimed it or was alerted is told
 *
 * Who may be alerted, and about what, is read again before every send (people.ts): only people who turned it on,
 * once an hour, and never about child safety.
 *
 * Pushes go only to the staff Admin app (push_devices.app = 'admin'). Nobody is pushed twice for
 * one item: each step sends to the users not alerted yet. Push failures are counted, never
 * thrown (a queue retry would alert again); a D1 failure throws so the message retries.
 */
import {
  MessageType,
  isReviewAlertPayload,
  reviewAlertText,
  reviewDecidedText,
  type ReviewAlertPayload,
  type ReviewAlertSettings,
  type ReviewPushKind,
} from '@al-ummah/shared-types';
import type { Logger } from '@al-ummah/logger';
import type { AlUmmahMessage, D1Database } from '../types';
import type { AlertPush, PushApp, PushProviderName, PushProviders, PushResult, PushTarget, StaffNotice } from '../push/provider';
import { atStep, giveHourBack, peopleToTell, takeHour, tellableReview } from './people';
import { alertedUsers, getReviewAlert, readReviewAlertSettings, recordAlertStep, recordReviewerEvent, startReviewAlert, type ReviewAlertRow } from './store';

export interface ReviewAlertQueue {
  send(message: AlUmmahMessage, options?: { delaySeconds?: number }): Promise<unknown>;
}

export interface ReviewAlertEnv {
  REPORTS_DB: D1Database;
  NOTIFICATIONS_DB?: D1Database;
  /** The processor's own producer: escalations are delayed messages to the same queue. */
  REVIEW_ALERTS_QUEUE?: ReviewAlertQueue;
}

type WithStore = Required<Pick<ReviewAlertEnv, 'NOTIFICATIONS_DB'>> & ReviewAlertEnv;

/** Where the Admin app opens an item. */
export const reviewItemUrl = (reviewId: string) => `/moderation/review/${encodeURIComponent(reviewId)}`;

/** Visible alerts are worth delivering for 10 minutes; a clear for an hour (a phone may be offline). */
const ALERT_TTL_SECONDS = 600;
const CLEAR_TTL_SECONDS = 3600;
const DECIDED_TTL_SECONDS = 3600;

interface AdminDeviceRow {
  install_id: string;
  user_id: string;
  app: PushApp;
  platform: string;
  provider: PushProviderName;
  token: string;
  locale: string | null;
}

export interface SendSummary {
  /** Users with at least one device that took the push. */
  reached: string[];
  devices: number;
  sent: number;
  failed: number;
  pruned: number;
}

/** Pushes to every Admin app install of `userIds`; prunes tokens the provider rejected. */
export async function pushToAdminDevices(
  db: D1Database,
  providers: PushProviders,
  userIds: string[],
  build: (locale: string | null) => AlertPush,
  logger: Logger,
): Promise<SendSummary> {
  return sendToAdminDevices(db, userIds, (target) => providers[target.provider].sendAlert(target, build(target.locale)), logger);
}

/** Any push to every Admin app install of `userIds`; prunes tokens the provider rejected. */
export async function sendToAdminDevices(db: D1Database, userIds: string[], send: (target: PushTarget) => Promise<PushResult>, logger: Logger): Promise<SendSummary> {
  const summary: SendSummary = { reached: [], devices: 0, sent: 0, failed: 0, pruned: 0 };
  if (userIds.length === 0) return summary;
  const { results } = await db
    .prepare(
      `SELECT install_id, user_id, app, platform, provider, token, locale FROM push_devices
       WHERE user_id IN (${userIds.map(() => '?').join(', ')}) AND app = 'admin'`,
    )
    .bind(...userIds)
    .all<AdminDeviceRow>();
  const devices = results ?? [];
  summary.devices = devices.length;
  const reached = new Set<string>();
  const invalid: AdminDeviceRow[] = [];
  await Promise.all(
    devices.map(async (row) => {
      const target: PushTarget = { installId: row.install_id, userId: row.user_id, app: row.app, platform: row.platform, provider: row.provider, token: row.token, locale: row.locale };
      try {
        const result = await send(target);
        if (result.ok) {
          summary.sent++;
          reached.add(row.user_id);
          return;
        }
        summary.failed++;
        if (result.invalidToken) invalid.push(row);
        else logger.warn('[ReviewAlerts] Push failed', { provider: row.provider, installId: row.install_id, error: result.error });
      } catch (error) {
        summary.failed++;
        logger.warn('[ReviewAlerts] Push provider threw', { provider: row.provider, installId: row.install_id, error: String(error) });
      }
    }),
  );
  if (invalid.length > 0) {
    await db.batch(invalid.map((row) => db.prepare('DELETE FROM push_devices WHERE install_id = ? AND token = ?').bind(row.install_id, row.token)));
    summary.pruned = invalid.length;
  }
  summary.reached = [...reached].sort();
  return summary;
}

const alertFor = (reviewId: string) => (locale: string | null): AlertPush => ({
  kind: 'alert',
  reviewId,
  ...reviewAlertText(locale),
  actionUrl: reviewItemUrl(reviewId),
  ttlSeconds: ALERT_TTL_SECONDS,
});

const decidedNotice = (reviewId: string, locale: string | null): StaffNotice => ({
  alert: 'review_decided',
  ...reviewDecidedText(locale),
  actionUrl: reviewItemUrl(reviewId),
  urgent: false,
  ttlSeconds: DECIDED_TTL_SECONDS,
});

const clearFor = (reviewId: string) => (): AlertPush => ({ kind: 'clear', reviewId, ttlSeconds: CLEAR_TTL_SECONDS });

export interface ReviewAlertOutcome {
  event: ReviewAlertPayload['event'];
  reviewId: string;
  status: 'sent' | 'skipped' | 'recorded';
  reason?: string;
  recipients?: number;
  summary?: SendSummary;
}

/** Sends to those whose hour is free; the hour goes back to anyone no device of whom took it. */
async function tell(env: WithStore, kind: ReviewPushKind, people: string[], now: number, send: (target: PushTarget) => Promise<PushResult>, logger: Logger): Promise<{ recipients: number; summary: SendSummary }> {
  const taken: string[] = [];
  for (const userId of people) if (await takeHour(env.REPORTS_DB, kind, userId, now)) taken.push(userId);
  const summary = await sendToAdminDevices(env.NOTIFICATIONS_DB, taken, send, logger);
  for (const userId of taken) if (!summary.reached.includes(userId)) await giveHourBack(env.REPORTS_DB, kind, userId, now);
  return { recipients: taken.length, summary };
}

async function alertStep(env: WithStore, providers: PushProviders, row: ReviewAlertRow, settings: ReviewAlertSettings, step: 0 | 1 | 2, now: number, logger: Logger) {
  const already = new Set(alertedUsers(row));
  // seniorOnly: child safety and extremism, told to nobody whatever the review says now
  const review = row.senior_only === 1 ? null : await tellableReview(env.REPORTS_DB, row.review_id, 'waiting');
  const people = review ? atStep(await peopleToTell(env.REPORTS_DB, 'review_waiting', now), settings, step, now).filter((u) => !already.has(u) && u !== review.appealFrom) : [];
  const build = alertFor(row.review_id);
  const told = await tell(env, 'review_waiting', people, now, (target) => providers[target.provider].sendAlert(target, build(target.locale)), logger);
  await recordAlertStep(env.NOTIFICATIONS_DB, row, step, told.summary.reached, now);
  return told;
}

/** Whoever claimed the review or was alerted about it, except the person who decided it. */
async function tellDecided(env: WithStore, providers: PushProviders, row: ReviewAlertRow, decidedBy: string | undefined, now: number, logger: Logger): Promise<void> {
  const followers = new Set([...alertedUsers(row), ...(row.claimed_by ? [row.claimed_by] : [])]);
  if (row.senior_only === 1 || followers.size === 0) return;
  const settings = await readReviewAlertSettings(env.REPORTS_DB);
  if (!settings.enabled || !(await tellableReview(env.REPORTS_DB, row.review_id, 'decided'))) return;
  const paused = new Set(settings.rota.filter((entry) => entry.paused).map((entry) => entry.userId));
  const people = (await peopleToTell(env.REPORTS_DB, 'review_decided', now)).filter((u) => followers.has(u) && u !== decidedBy && !paused.has(u));
  await tell(env, 'review_decided', people, now, (target) => providers[target.provider].sendNotice(target, decidedNotice(row.review_id, target.locale)), logger);
}

export async function handleReviewAlert(env: ReviewAlertEnv, providers: PushProviders, p: ReviewAlertPayload, logger: Logger, now = Date.now()): Promise<ReviewAlertOutcome> {
  if (!env.NOTIFICATIONS_DB) {
    logger.warn('[ReviewAlerts] NOTIFICATIONS_DB not bound; alert dropped', { reviewId: p.reviewId, event: p.event });
    return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'no_store' };
  }
  const e = env as WithStore;

  if (p.event === 'held') {
    const settings = await readReviewAlertSettings(env.REPORTS_DB);
    const row = await startReviewAlert(e.NOTIFICATIONS_DB, p);
    if (row.claimed_at !== null || row.decided_at !== null) return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'already_handled' };
    const { recipients, summary } = await alertStep(e, providers, row, settings, 0, now, logger);
    if (settings.enabled && env.REVIEW_ALERTS_QUEUE) {
      for (const [step, after] of [[1, settings.escalateAllAfterSeconds], [2, settings.escalateSeniorsAfterSeconds]] as const) {
        const payload: ReviewAlertPayload = { event: 'escalate', reviewId: p.reviewId, step, at: p.at };
        // Delay from the hold, not from now: a slow first send does not push the escalations back
        const delaySeconds = Math.max(0, Math.round((p.at + after * 1000 - now) / 1000));
        await env.REVIEW_ALERTS_QUEUE.send({ id: `review-alert-${p.reviewId}-${step}-${p.at}`, type: MessageType.ReviewAlert, timestamp: now, payload: payload as unknown as Record<string, unknown> }, { delaySeconds });
      }
    } else if (settings.enabled) {
      logger.warn('[ReviewAlerts] REVIEW_ALERTS_QUEUE not bound; escalations not scheduled', { reviewId: p.reviewId });
    }
    return { event: p.event, reviewId: p.reviewId, status: 'sent', recipients, summary };
  }

  if (p.event === 'escalate') {
    const row = await getReviewAlert(e.NOTIFICATIONS_DB, p.reviewId);
    if (!row) return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'unknown_item' };
    // A newer hold of the same review restarted the clock: this escalation belongs to the old one
    if (row.held_at !== p.at) return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'superseded' };
    if (row.claimed_at !== null || row.decided_at !== null) return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'already_handled' };
    const settings = await readReviewAlertSettings(env.REPORTS_DB);
    const { recipients, summary } = await alertStep(e, providers, row, settings, p.step!, now, logger);
    return { event: p.event, reviewId: p.reviewId, status: 'sent', recipients, summary };
  }

  const known = await recordReviewerEvent(e.NOTIFICATIONS_DB, p.event, p.reviewId, p.userId, p.at);
  if (!known) return { event: p.event, reviewId: p.reviewId, status: 'skipped', reason: 'unknown_item' };
  if (p.event === 'opened') return { event: p.event, reviewId: p.reviewId, status: 'recorded' };

  // claimed / decided: clear the alert on the devices that got it
  const row = await getReviewAlert(e.NOTIFICATIONS_DB, p.reviewId);
  const clearUsers = alertedUsers(row).filter((u) => p.event === 'decided' || u !== p.userId);
  const summary = await pushToAdminDevices(e.NOTIFICATIONS_DB, providers, clearUsers, clearFor(p.reviewId), logger);
  if (p.event === 'decided' && row) await tellDecided(e, providers, row, p.userId, now, logger);
  return { event: p.event, reviewId: p.reviewId, status: 'recorded', recipients: clearUsers.length, summary };
}

interface BatchMessage {
  body: AlUmmahMessage;
  ack?: () => void;
  retry?: (options?: { delaySeconds?: number }) => void;
}

/** One message per batch in the wrangler config, but any size works. */
export async function processReviewAlertBatch(batch: { messages: readonly BatchMessage[] }, env: ReviewAlertEnv, providers: PushProviders, logger: Logger): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (body?.type !== MessageType.ReviewAlert || !isReviewAlertPayload(body.payload)) {
      logger.warn('[ReviewAlerts] Malformed message dropped', { id: body?.id, type: body?.type });
      message.ack?.();
      continue;
    }
    try {
      const outcome = await handleReviewAlert(env, providers, body.payload, logger);
      logger.debug('[ReviewAlerts] Handled', { ...outcome, summary: outcome.summary ? { ...outcome.summary, reached: outcome.summary.reached.length } : undefined });
      message.ack?.();
    } catch (error) {
      logger.error('[ReviewAlerts] Store failed; retrying', { reviewId: body.payload.reviewId, event: body.payload.event, error: error instanceof Error ? error.message : String(error) });
      message.retry?.({ delaySeconds: 1 });
    }
  }
}
