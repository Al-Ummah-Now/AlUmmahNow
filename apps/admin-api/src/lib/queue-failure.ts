import { logger } from './logger';

/**
 * A batch a consumer throws on is delivered again at once, and the platform's record of it has no reason: it is
 * logged here, then thrown on.
 */
export async function withBatchFailureLog<T>(batch: { queue: string; messages: readonly { attempts?: number }[] }, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    logger.error('[Queue] Batch failed; every message in it is delivered again', {
      queue: batch.queue, messages: batch.messages.length, attempts: Math.max(0, ...batch.messages.map((m) => m.attempts ?? 0)), error,
    });
    throw error;
  }
}
