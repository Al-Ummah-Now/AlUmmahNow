import { LOG_ONLY_MESSAGE_TYPES, MessageType, QueueMessage } from '@al-ummah/shared-types';
import { logger } from './logger';

// Re-export for use
export { MessageType, QueueMessage };

export type Message<T> = QueueMessage<T>;

function messageTypeName(type: MessageType): string {
  return typeof MessageType[type] === 'string' ? MessageType[type] : String(type);
}

export default class Queue {
  private queue: any;

  constructor(queue?: any) {
    this.queue = queue;
  }

  /** Sends one message. One the processor would only log is not sent (LOG_ONLY_MESSAGE_TYPES). */
  async send<T>(type: MessageType, payload: T) {
    if (LOG_ONLY_MESSAGE_TYPES.has(type)) return;
    try {
      if (!this.queue) {
        logger.warn("Queue binding not provided, skipping send", {
          messageType: type,
          messageTypeName: messageTypeName(type),
        });
        return;
      }
      await this.queue.send({
        id: crypto.randomUUID(),
        type: type,
        payload: payload,
        timestamp: Date.now()
      });
    }
    catch (error) {
      logger.error("Error sending message to queue", {
        messageType: type,
        messageTypeName: messageTypeName(type),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async sendMessage<T>(message: Message<T>) {
    if (LOG_ONLY_MESSAGE_TYPES.has(message.type)) return;
    try {
      if (!this.queue) {
        logger.warn("Queue binding not provided, skipping send", {
          messageType: message.type,
          messageTypeName: messageTypeName(message.type),
        });
        return;
      }
      await this.queue.send(message);
    }
    catch (error) {
      logger.error("Error sending message to queue", {
        messageType: message.type,
        messageTypeName: messageTypeName(message.type),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
