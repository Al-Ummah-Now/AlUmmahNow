import { LOG_ONLY_MESSAGE_TYPES, MessageType, QueueMessage } from '@al-ummah/shared-types';
import { logger } from './logger';
import { currentRequestOrigin } from '@al-ummah/shared-types/error-trail';

// Re-export for backward compatibility
export { MessageType, QueueMessage };

// Legacy Message type alias (deprecated - use QueueMessage instead)
export type Message<T> = QueueMessage<T>;

function messageTypeName(type: MessageType): string {
    return typeof MessageType[type] === 'string' ? MessageType[type] : String(type);
}

// Helper function for channel section events
export async function queueChannelSectionEvent(queue: any, type: MessageType, payload: any) {
    try {
        await queue.send({
            id: crypto.randomUUID(),
            type: type,
            payload: payload,
            timestamp: Date.now()
        });
    } catch (error) {
        logger.error("Error sending channel section event to queue", {
            messageType: type,
            messageTypeName: messageTypeName(type),
            error: error instanceof Error ? error.message : String(error),
        });
    }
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
            const origin = currentRequestOrigin();
            await this.queue.send({
                id: crypto.randomUUID(),
                type: type,
                payload: payload,
                timestamp: Date.now(),
                // Where the request that queued it came from: a failed job's Errors entry shows it
                ...(origin ? { origin } : {}),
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

    async sendBatch<T>(all: Message<T>[]) {
        const messages = all.filter((message) => !LOG_ONLY_MESSAGE_TYPES.has(message.type));
        if (messages.length === 0) return;
        try {
            if (!this.queue) {
                logger.warn("Queue binding not provided, skipping sendBatch", { count: messages.length });
                return;
            }
            const chunkSize = 100;
            for (let i = 0; i < messages.length; i += chunkSize) {
                const chunk = messages.slice(i, i + chunkSize).map((value) => ({
                    body: JSON.stringify(value),
                }));
                await this.queue.sendBatch(chunk);
            }
        }
        catch (error) {
            const messageTypes = Array.from(new Set(messages.map((m) => messageTypeName(m.type))));
            logger.error("Error sending message batch to queue", {
                count: messages.length,
                messageTypes,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
};