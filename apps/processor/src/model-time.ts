/**
 * The queue run's time for messages whose work is model calls (captions, translation, categories, the
 * kids check). The runtime ends a run after 15 minutes without a word, and a batch of the videos queue
 * holds up to ten such messages, one after the other. So a message is not started late in a run: it goes
 * back to the queue as a new message, which costs none of its retries.
 */
import type { Logger } from '@al-ummah/logger';

/** No message starts after this much of a run: the longest one (a translation step, 7 minutes) still ends inside the 15 */
export const MODEL_MESSAGES_MS = 7 * 60_000;

interface HeldMessage {
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** `work` for each message, one after the other, while there is time. */
export async function whileInTime<M extends HeldMessage>(messages: readonly M[], runStartedAt: number, queue: { send(body: unknown): Promise<unknown> } | undefined, logger: Logger, work: (message: M) => Promise<void>): Promise<void> {
  let handedBack = 0;
  for (const message of messages) {
    if (Date.now() - runStartedAt < MODEL_MESSAGES_MS) {
      await work(message);
      continue;
    }
    handedBack++;
    try {
      if (!queue) throw new Error('MESSAGE_QUEUE binding missing');
      await queue.send(message.body);
      message.ack();
    } catch (error) {
      logger.warn('[Queue] Message not handed back; the queue retries it', { error: error instanceof Error ? error.message : String(error) });
      message.retry();
    }
  }
  if (handedBack) logger.warn('[Queue] No time left in this run; messages go back to the queue', { handedBack, of: messages.length });
}
