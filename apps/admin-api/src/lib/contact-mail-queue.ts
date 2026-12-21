/**
 * Contact us mail runs off the request path: requests enqueue one message per
 * email on CONTACT_MAIL_QUEUE (al-ummah-now-contact-mail[-env]) and this
 * worker's queue consumer sends it.
 *
 * - Retries: failures worth retrying (network, 429, 5xx) back off
 *   exponentially (30 s, 1, 2, 4, 8 min) up to MAX_ATTEMPTS.
 * - Final failure (attempts used up, or a permanent error such as no key or a
 *   refused address): the delivery is marked failed, the message is flagged
 *   (send_failed_at, shown in the admin inbox with a Retry button) and a record
 *   goes to the platform DLQ (ERRORS_DLQ, al-ummah-now-dlq[-env]): the
 *   processor logs it as a `[DLQ]` alert and keeps it in dead_letters. The
 *   queue's own dead_letter_queue is that DLQ too, as a backstop.
 * - Idempotent: a delivery already sent (or sunk/skipped) is not sent again,
 *   and Resend gets an Idempotency-Key per email.
 */
import { brandOfEnv } from '@al-ummah/tenancy';
import { contactInboxes, contactReplyTo } from './contact-inboxes';
import type { AdminBindings } from '../base/types';
import { newErrorRef, scrubEvent, type ChannelInviteMailJob, type ChannelMoveMailJob } from '@al-ummah/shared-types';
import { logger } from './logger';
import { isSinkAddress } from './contact';
import { getContactMessage, deliveryStatus, recordDelivery, type MailKind } from './contact-store';
import { renderAcknowledgement, renderInboxNotification, renderReply, replyLocaleOf, sendContactEmail } from './contact-email';
import { isWarningMailJob, processWarningMailJob, type WarningMailJob } from './warning-mail';
import { isRejectionMailJob, processRejectionMailJob, type RejectionMailJob } from './review/rejection-mail';
import { isNewsletterMailJob, processNewsletterMailJob, type NewsletterMailJob } from './newsletter-mail';
import { isCostAlertMailJob, processCostAlertMailJob, type CostAlertMailJob } from './cost-alert-mail';
import { isTierRequestMailJob, processTierRequestMailJob, type TierRequestMailJob } from './tier-request-mail';
import { isWorkflowNotifyJob, processWorkflowNotifyJob, type WorkflowNotifyJob } from './workflows/notify';
import { isChannelMoveMailJob, processChannelMoveMailJob } from './channel-move-mail';
import { isChannelInviteMailJob, processChannelInviteMailJob } from './channel-invite-mail';
import { isSafetyMailJob, processSafetyMailJob, type SafetyMailJob } from './moderation/safetyMail';
import { isTierChangeMailJob, processTierChangeMailJob, type TierChangeMailJob } from './tier-change-mail';

export const CONTACT_MAIL_VERSION = 1;
/** Keep equal to max_retries + 1 of the contact-mail consumer in wrangler*.jsonc. */
export const MAX_ATTEMPTS = 6;

export interface ContactMailJob {
  v: typeof CONTACT_MAIL_VERSION;
  kind: MailKind;
  messageId: string;
  /** Replies: the contact_notes row */
  noteId?: string;
}

export interface QueueMessageLike<T> {
  id: string;
  body: T;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** Seconds before attempt n+1 after attempt n failed: 30 s doubling, at most 15 min. */
export function backoffSeconds(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 900);
}

/** Delivery states after which an email is never sent again. */
const DONE = new Set(['sent', 'sunk', 'skipped']);

/**
 * Enqueues the jobs. Returns false when the queue refused them: the caller
 * marks those deliveries failed so an admin sees them and can retry.
 */
export async function enqueueContactMail(env: Pick<AdminBindings, 'CONTACT_MAIL_QUEUE'>, jobs: ContactMailJob[]): Promise<boolean> {
  if (!env.CONTACT_MAIL_QUEUE) {
    logger.error('[ContactMail] CONTACT_MAIL_QUEUE is not bound');
    return false;
  }
  try {
    await env.CONTACT_MAIL_QUEUE.sendBatch(jobs.map((body) => ({ body, contentType: 'json' as const })));
    return true;
  } catch (error) {
    logger.error('[ContactMail] Enqueue failed', { error: error instanceof Error ? error.message : String(error), jobs: jobs.length });
    return false;
  }
}

/** Needs-action item key of one email (lib/errors-actions.ts "contact-email" retries it). */
export function contactMailItemKey(job: Pick<ContactMailJob, 'kind' | 'messageId' | 'noteId'>): string {
  return `contact-email:${job.messageId}:${job.kind}${job.noteId ? `:${job.noteId}` : ''}`.slice(0, 160);
}

/**
 * Flags a final failure on the admin Errors page: a needs-action item linking
 * to the message, with Retry (queues the email again). Never throws.
 */
async function flagContactMailFailure(env: AdminBindings, job: ContactMailJob, reason: string): Promise<void> {
  const event = scrubEvent({
    app: 'admin-api',
    kind: 'action',
    ref: newErrorRef(),
    message: `Contact ${job.kind} email not sent: ${reason}`,
    environment: env.ENVIRONMENT,
    occurredAt: new Date().toISOString(),
    action: {
      key: contactMailItemKey(job),
      source: 'email',
      title: 'Contact email not sent',
      itemType: 'contact-message',
      itemId: job.messageId,
      itemUrl: `/contact/${encodeURIComponent(job.messageId)}`,
      retry: { kind: 'builtin', handler: 'contact-email', args: { id: job.messageId, kind: job.kind, ...(job.noteId ? { noteId: job.noteId } : {}) } },
      retryLabel: 'Resend email',
    },
  });
  if (!event) return;
  try {
    // Imported lazily: the errors pipeline imports lib/errors-actions.ts, which imports this module
    const { ingestAndAlert } = await import('../endpoints/errors/ErrorsIngest');
    await ingestAndAlert(env, [event]);
  } catch (error) {
    logger.error('[ContactMail] Could not flag the failure on the Errors page', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Closes the item once an admin queued the email again from the inbox. Never throws. */
export async function resolveContactMailItem(env: AdminBindings, job: Pick<ContactMailJob, 'kind' | 'messageId' | 'noteId'>): Promise<void> {
  try {
    const { enqueueIngest } = await import('../endpoints/errors/ErrorsIngest');
    await enqueueIngest(env, { v: 1, events: [], resolved: [contactMailItemKey(job)], trustedRetry: true, receivedAt: new Date().toISOString() });
  } catch (error) {
    logger.error('[ContactMail] Could not resolve the Errors page item', { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Reports a final failure: the platform DLQ (processor DLQ consumer →
 * dead_letters) and a needs-action item on the admin Errors page.
 */
export async function reportContactMailFailure(env: AdminBindings, job: ContactMailJob, reason: string, attempts: number): Promise<void> {
  logger.error('[ContactMail] Delivery failed for good', { alert: 'contact_mail_failed', environment: env.ENVIRONMENT, ...job, attempts, reason });
  if (job?.messageId) await flagContactMailFailure(env, job, reason);
  try {
    await env.ERRORS_DLQ?.send({
      id: `contact-${job.kind}-${job.noteId ?? job.messageId}`,
      type: 'contact_mail',
      failureReason: `Contact ${job.kind} email for message ${job.messageId} failed after ${attempts} attempt(s): ${reason}`.slice(0, 1000),
      job,
    });
  } catch (error) {
    // The message is already flagged in the inbox; the log line above is the alert
    logger.error('[ContactMail] Could not report to the DLQ', { error: error instanceof Error ? error.message : String(error) });
  }
}

type Outcome = 'done' | 'retry' | 'failed';

/** Sends one job. Never throws; the caller acks or retries by the outcome. */
export async function processContactMailJob(env: AdminBindings, msg: QueueMessageLike<ContactMailJob>, now = () => new Date()): Promise<Outcome> {
  const job = msg.body;
  const db = env.REPORTS_DB;
  const fail = async (reason: string): Promise<Outcome> => {
    await recordDelivery(db, { messageId: job.messageId, kind: job.kind, noteId: job.noteId, status: 'failed', error: reason, now: now() });
    await reportContactMailFailure(env, job, reason, msg.attempts);
    return 'failed';
  };

  try {
    if (!job || job.v !== CONTACT_MAIL_VERSION || !['notify', 'ack', 'reply'].includes(job.kind) || !job.messageId) {
      logger.error('[ContactMail] Malformed job dropped', { id: msg.id });
      await reportContactMailFailure(env, job ?? ({} as ContactMailJob), 'malformed job', msg.attempts);
      return 'done';
    }
    const message = await getContactMessage(db, job.messageId);
    // Deleted since it was queued: nothing to send
    if (!message) return 'done';
    const current = await deliveryStatus(db, job.messageId, job.kind, job.noteId);
    if (current === undefined) return 'done';
    if (current && DONE.has(current)) return 'done';

    const inbox = await contactReplyTo(db, brandOfEnv(env).email.support);
    let result: Awaited<ReturnType<typeof sendContactEmail>>;
    if (job.kind === 'notify') {
      const [to, ...alsoTo] = await contactInboxes(db, brandOfEnv(env).email.support);
      if (!to) result = { status: 'skipped' };
      // A test message (E2E address outside production) never reaches the real inbox
      else if (isSinkAddress(message.email, env.ENVIRONMENT)) result = { status: 'sunk' };
      else result = await sendContactEmail(env, { ...renderInboxNotification(message, { brand: brandOfEnv(env), to, adminUrl: env.ADMIN_WEB_URL, environment: env.ENVIRONMENT }), alsoTo }, { idempotencyKey: `contact-notify-${message.id}` });
    } else if (job.kind === 'ack') {
      result = await sendContactEmail(env, renderAcknowledgement(message, { brand: brandOfEnv(env), replyTo: inbox, environment: env.ENVIRONMENT }), { idempotencyKey: `contact-ack-${message.id}` });
    } else {
      const note = await db
        .prepare('SELECT body, email_subject FROM contact_notes WHERE id = ? AND message_id = ?')
        .bind(job.noteId ?? '', job.messageId)
        .first<{ body: string; email_subject: string | null }>();
      if (!note) return 'done';
      // In the language the admin picked when sending (kept in the stored subject)
      const locale = replyLocaleOf(note.email_subject, brandOfEnv(env)) ?? undefined;
      result = await sendContactEmail(env, renderReply(message, note.body, { brand: brandOfEnv(env), replyTo: inbox, environment: env.ENVIRONMENT, locale }), { idempotencyKey: `contact-reply-${job.noteId}` });
    }

    if (result.status !== 'failed') {
      await recordDelivery(db, { messageId: job.messageId, kind: job.kind, noteId: job.noteId, status: result.status, providerId: result.id, now: now() });
      return 'done';
    }
    if (result.retryable && msg.attempts < MAX_ATTEMPTS) {
      logger.warn('[ContactMail] Send failed; will retry', { ...job, attempts: msg.attempts, error: result.error });
      return 'retry';
    }
    return await fail(result.error ?? 'send failed');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (msg.attempts < MAX_ATTEMPTS) {
      logger.warn('[ContactMail] Job errored; will retry', { ...job, attempts: msg.attempts, error: reason });
      return 'retry';
    }
    try {
      return await fail(reason);
    } catch {
      // D1 itself is failing: let the queue dead-letter it (backstop DLQ)
      return 'retry';
    }
  }
}

/**
 * Queue consumer for CONTACT_MAIL_QUEUE: Contact us mail, account warning
 * emails (`kind: 'warning'`, lib/warning-mail.ts), "video not approved"
 * emails (`kind: 'review_rejected'`, lib/review/rejection-mail.ts), the newsletter
 * (`kind: 'newsletter_*'`, lib/newsletter-mail.ts) and tier request decisions
 * (`kind: 'tier_request'`, lib/tier-request-mail.ts) and tier changes (`kind: 'tier_changed'`,
 * lib/tier-change-mail.ts) and channel moves (`kind: 'channel_move'`, lib/channel-move-mail.ts) and
 * child safety alerts to super admins (`kind: 'safety_alert'`, lib/moderation/safetyMail.ts), which share the sender.
 */
export async function contactMailConsumer(
  batch: { messages: readonly QueueMessageLike<ContactMailJob | WarningMailJob | RejectionMailJob | NewsletterMailJob | TierRequestMailJob | TierChangeMailJob | ChannelMoveMailJob | ChannelInviteMailJob | SafetyMailJob>[] },
  env: AdminBindings,
): Promise<void> {
  const startedAt = Date.now();
  const outcomes: Record<string, number> = {};
  for (const msg of batch.messages) {
    const outcome = isWarningMailJob(msg.body)
      ? await processWarningMailJob(env, msg as QueueMessageLike<WarningMailJob>)
      : isRejectionMailJob(msg.body)
        ? await processRejectionMailJob(env, msg as QueueMessageLike<RejectionMailJob>)
        : isNewsletterMailJob(msg.body)
          ? await processNewsletterMailJob(env, msg as QueueMessageLike<NewsletterMailJob>)
        : isCostAlertMailJob(msg.body)
          ? await processCostAlertMailJob(env, msg as unknown as QueueMessageLike<CostAlertMailJob>)
          : isTierRequestMailJob(msg.body)
            ? await processTierRequestMailJob(env as never, msg as QueueMessageLike<TierRequestMailJob>)
            : isWorkflowNotifyJob(msg.body)
              ? await processWorkflowNotifyJob(env as never, msg as unknown as QueueMessageLike<WorkflowNotifyJob>)
            : isChannelMoveMailJob(msg.body)
              ? await processChannelMoveMailJob(env as never, msg as unknown as QueueMessageLike<ChannelMoveMailJob>)
            : isChannelInviteMailJob(msg.body)
              ? await processChannelInviteMailJob(env as never, msg as unknown as QueueMessageLike<ChannelInviteMailJob>)
            : isSafetyMailJob(msg.body)
              ? await processSafetyMailJob(env as never, msg as QueueMessageLike<SafetyMailJob>)
            : isTierChangeMailJob(msg.body)
              ? await processTierChangeMailJob(env as never, msg as QueueMessageLike<TierChangeMailJob>)
              : await processContactMailJob(env, msg as QueueMessageLike<ContactMailJob>);
    const kind = (msg.body as { kind?: string } | undefined)?.kind ?? 'unknown';
    outcomes[`${kind}:${outcome}`] = (outcomes[`${kind}:${outcome}`] ?? 0) + 1;
    if (outcome === 'retry') msg.retry({ delaySeconds: backoffSeconds(msg.attempts) });
    else msg.ack();
  }
  // One summary line per batch (info at stage and below): shows the consumer ran and what each job
  // ended as. Without it a delivery left "queued" could not tell a batch that never arrived from one
  // that ended quietly (#1128, local stack)
  logger.job({
    job: 'contact-mail-batch',
    outcome: Object.keys(outcomes).some((k) => k.endsWith(':retry') || k.endsWith(':failed')) ? 'retry' : 'ok',
    messages: batch.messages.length,
    outcomes,
    durationMs: Date.now() - startedAt,
  });
}
