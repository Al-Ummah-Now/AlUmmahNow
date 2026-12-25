/**
 * Queue handling for suggested Shorts (MessageType.ShortsSuggest on the videos queue).
 *
 * Retries back off (30 s, 60 s, 120 s, capped). The job decides what is retryable: a run whose
 * every window failed stays `analyzing` until the last attempt, then it is marked `failed` (the
 * allowance is given back) and the message is acked: the run row is the record, Studio shows the
 * failure and the creator can ask again. A D1 or R2 error before the run could be updated is
 * retried, then goes to the DLQ (stored and alerted). An analysis that used up its share of the queue
 * run goes on as a new message (`continued`), which has retries of its own.
 */
import type { Logger } from '@al-ummah/logger';
import { MessageType, isShortsSuggestPayload, type ExecutionContextLike } from '@al-ummah/shared-types';
import { handleShortsSuggest, type ShortsSuggestEnv } from './suggest';

/** Matches max_retries of the videos consumer in the wrangler configs. */
export const SHORTS_SUGGEST_MAX_RETRIES = 3;
const BASE_DELAY_SECONDS = 30;
const MAX_DELAY_SECONDS = 600;

export interface ShortsSuggestQueueMessage {
  body: { id?: string; type?: number; payload?: unknown };
  attempts?: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
}

export const shortsSuggestRetryDelay = (attempts: number): number => Math.min(MAX_DELAY_SECONDS, BASE_DELAY_SECONDS * 2 ** Math.max(0, attempts - 1));

export function isShortsSuggestMessage(message: { body?: { type?: unknown } | null }): boolean {
  return message.body?.type === MessageType.ShortsSuggest;
}

export async function processShortsSuggestMessages(messages: ShortsSuggestQueueMessage[], env: ShortsSuggestEnv, logger: Logger, now?: number, ctx?: ExecutionContextLike, runStartedAt?: number): Promise<void> {
  for (const message of messages) {
    const payload = message.body?.payload;
    if (!isShortsSuggestPayload(payload)) {
      logger.warn('[ShortsSuggest] Invalid message dropped', { id: message.body?.id });
      message.ack();
      continue;
    }
    const attempts = message.attempts ?? 1;
    try {
      const outcome = await handleShortsSuggest(payload, env, logger, { lastAttempt: attempts > SHORTS_SUGGEST_MAX_RETRIES, attempt: attempts, ...(ctx ? { ctx } : {}), ...(runStartedAt !== undefined ? { runStartedAt } : {}), ...(now !== undefined ? { now } : {}) });
      if (outcome.status === 'retry') message.retry({ delaySeconds: shortsSuggestRetryDelay(attempts) });
      else message.ack();
    } catch (error) {
      logger.error('[ShortsSuggest] Job failed', { id: message.body?.id, runId: payload.runId, attempts, error: error instanceof Error ? error.message : String(error) });
      message.retry({ delaySeconds: shortsSuggestRetryDelay(attempts) });
    }
  }
}
