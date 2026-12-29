import type { Logger } from '@al-ummah/logger';
import { emitJob, reportNeedsAction, type ErrorReporterEnv, type ExecutionContextLike, type JobsQueueEnv } from '@al-ummah/shared-types';
import { reportImageResult } from '../review/resend';
import { MessageType, type QueueEnvironment } from '../types';
import { deadLetterJob, transcodeVideoOf } from './jobs';
import { newVideoNotice, payloadId, storeDeadLetter, toPrivateDeadLetterRecord, type DeadLetterRecord } from './store';

export interface DeadLetterQueueMessage {
  /** Queue message id (Cloudflare Queues). */
  id?: string;
  body: unknown;
  attempts?: number;
  ack: () => void;
  retry: () => void;
}

/** A DLQ batch: queue names end in `-dlq`, `-dlq-qa` or `-dlq-stage`. */
export function isDeadLetterQueue(queue: string | undefined): boolean {
  return !!queue && /(^|-)dlq(-|$)/.test(queue);
}

/**
 * Flags a stored dead letter on the admin Errors page, with a Replay action
 * (admin-api → processor POST /dlq/replay). Same key on a redelivery, so one item.
 */
export function flagDeadLetter(env: ErrorReporterEnv, ctx: ExecutionContextLike | undefined, record: DeadLetterRecord): void {
  // A Contact us email that failed for good: admin-api already flags it with a
  // Retry that queues the email again (lib/contact-mail-queue.ts); a Replay here could not send it
  if (record.type_name === 'contact_mail') return;
  // A new upload's playlist add: api-videos flags it with a Retry that queues the add again
  // (lib/playlistUploadAdds.ts); a Replay here could not run it
  if (record.body_json.includes('"kind":"playlist-add"')) return;
  // An admin job: api-videos records a job that failed for good and flags it with its own Retry, so one reaches
  // the DLQ only when that could not be recorded. Replay cannot run an admin job (replayDeadLetter refuses it):
  // the item links to the job, whose Jobs page Retry starts it again.
  if (record.source === 'admin-jobs') {
    const jobId = adminJobIdOf(record.body_json);
    reportNeedsAction('processor', env, ctx, {
      key: `dlq:${record.id}`.slice(0, 160),
      source: 'dlq',
      title: 'Admin job delivery dead-lettered',
      message: record.failure_reason || "The admin jobs queue gave up on this job's delivery before its failure was recorded. Open the job to retry it.",
      itemType: 'admin-job',
      itemId: jobId ?? record.message_id ?? record.id,
      ...(jobId ? { itemUrl: `/jobs/${encodeURIComponent(jobId)}` } : {}),
      extra: { dlq: record.dlq, type: record.type_name },
    });
    return;
  }
  // A transcode queue message: apps/media could not tell api-videos how it ended. The video's own Transcode again is
  // its retry; other kinds are retried where they were asked for
  if (record.source === 'transcode') {
    const videoId = transcodeVideoOf(record);
    reportNeedsAction('processor', env, ctx, {
      key: `dlq:${record.id}`.slice(0, 160),
      source: 'dlq',
      title: `Media job dead-lettered (${record.type_name})`,
      message: "The transcode queue gave up on this job, and the videos API was not told how it ended",
      itemType: videoId ? 'video' : 'dead-letter',
      itemId: videoId ?? record.id,
      ...(videoId ? { itemUrl: `/videos/${videoId}` } : {}),
      ...(videoId && record.type_name === 'transcode' ? { retry: { kind: 'service' as const, service: 'api-videos', path: '/internal/media/retry', body: { videoId } } } : {}),
      extra: { dlq: record.dlq, type: record.type_name },
    });
    return;
  }
  // An image check whose result was not taken: the saved result is sent again, not the message
  const reviewId = record.message_type === MessageType.ImageReviewScan ? payloadId(record.body_json, 'reviewId') : null;
  if (reviewId) {
    reportImageResult(env, ctx, reviewId, 'The check could not hand over its result and the queue gave up. The result is sent again every hour; Retry sends it now.');
    return;
  }
  // Nobody else would notice: the video is there, its subscribers just never hear of it
  const video = newVideoNotice(record);
  if (video) {
    const begun = !!video.afterUserId || !!video.credited?.turn;
    reportNeedsAction('processor', env, ctx, {
      key: `dlq:${record.id}`.slice(0, 160),
      source: 'dlq',
      title: 'New-video notices not sent',
      message: `${begun ? 'Some subscribers got no notice of this new video' : 'The subscribers got no notice of this new video'}. Sending again reaches only those who have not had it. Cause: ${record.failure_reason || 'the queue gave up after its retries'}`,
      itemType: 'video',
      itemId: video.entityId,
      itemUrl: `/videos/${encodeURIComponent(video.entityId)}`,
      retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: record.id } },
      retryLabel: 'Send the notices',
      extra: { dlq: record.dlq, type: record.type_name },
    });
    return;
  }
  reportNeedsAction('processor', env, ctx, {
    key: `dlq:${record.id}`.slice(0, 160),
    source: 'dlq',
    title: record.source === 'moderation' ? 'Moderation scan dead-lettered' : `Queue message dead-lettered (${record.type_name})`,
    // `attempts` is this DLQ delivery's count (1 on arrival), not the source queue's: never "gave up after 1 attempt"
    message: record.failure_reason || "Moved to the dead-letter queue after the source queue's retries",
    itemType: 'dead-letter',
    itemId: record.message_id ?? record.id,
    ...(record.source === 'moderation' ? { itemUrl: '/moderation' } : {}),
    retry: { kind: 'service', service: 'processor', path: '/dlq/replay', body: { id: record.id } },
    retryLabel: 'Replay message',
    extra: { dlq: record.dlq, type: record.type_name },
  });
}

/** The admin job a dead-lettered AdminJob message was for (its payload.jobId), when the body says. */
function adminJobIdOf(bodyJson: string): string | null {
  try {
    const jobId = (JSON.parse(bodyJson) as { payload?: { jobId?: unknown } } | null)?.payload?.jobId;
    return typeof jobId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(jobId) ? jobId : null;
  } catch {
    return null;
  }
}

/**
 * Log every dead-lettered message as a structured alert, store it in D1 and
 * flag it on the admin Errors page (needs action, with Replay).
 * A message is acked only once stored; when D1 is missing or failing it is
 * retried, so it stays in the DLQ (the DLQ consumer has no DLQ of its own).
 */
export async function processDeadLetterBatch(
  batch: { queue?: string; messages: DeadLetterQueueMessage[] },
  env: Pick<QueueEnvironment, 'NOTIFICATIONS_DB' | 'ENVIRONMENT'> & ErrorReporterEnv & JobsQueueEnv,
  logger: Logger,
  now = Date.now(),
  ctx?: ExecutionContextLike
): Promise<void> {
  const dlq = batch.queue ?? 'unknown';
  for (const message of batch.messages) {
    const record = await toPrivateDeadLetterRecord(
      { queueMessageId: message.id ?? `${dlq}:${now}:${Math.random().toString(36).slice(2)}`, dlq, attempts: message.attempts ?? 1, body: message.body },
      now
    );
    // The alert: one structured error per dead-lettered message.
    logger.error('[DLQ] Message dead-lettered', {
      alert: 'queue_dead_letter',
      environment: env.ENVIRONMENT,
      dlq,
      id: record.id,
      messageId: record.message_id,
      type: record.type_name,
      source: record.source,
      failureReason: record.failure_reason,
    });
    if (!env.NOTIFICATIONS_DB) {
      logger.error('[DLQ] NOTIFICATIONS_DB not bound; dead letter kept in the queue', { id: record.id });
      message.retry();
      continue;
    }
    try {
      await storeDeadLetter(env.NOTIFICATIONS_DB, record);
      message.ack();
      flagDeadLetter(env, ctx, record);
      const job = deadLetterJob(record, now);
      if (job) await emitJob(env, ctx, job);
    } catch (error) {
      logger.error('[DLQ] Failed to store dead letter', { id: record.id, error: error instanceof Error ? error.message : String(error) });
      message.retry();
    }
  }
}
