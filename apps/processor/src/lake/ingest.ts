/**
 * The lake step of the processor's queue handler (wiki AUN-ANALYTICS-LAKE, "Ingest").
 *
 * Runs before a batch is processed: every analytics message's lake events go to R2 in one
 * object. When R2 refuses the write, the messages that carry events are retried with backoff
 * BEFORE anything else happens to them, so the counters and every other side effect run once,
 * on the delivery that also reaches the lake. On the last attempts the messages are processed
 * without the lake (the D1 counters stay the source of truth until the cut-over), and the
 * admin Errors page gets one needs-action item; the hourly reconciliation shows the gap.
 *
 * Off unless ANALYTICS_LAKE is bound.
 */
import type { LakeBucket } from './bucket';
import { LAKE_MESSAGE_TYPES, lakeEventsOf, type LakeEvent, type LakeMessage } from './events';
import { clockFrom, hashViewer } from './viewer-keys';
import { writeLakeObject } from './writer';
import type { MessageType } from '@al-ummah/shared-types';
import { isValidEnvelope } from '../lib/envelope';

/** Deliveries a message is held back for while the lake cannot be written (main queue max_retries is 3). */
export const LAKE_HOLD_ATTEMPTS = 2;
/** Backoff of a held message, by attempt (seconds). */
export const LAKE_HOLD_DELAYS = [60, 300] as const;

export interface LakeQueueMessage {
	body: LakeMessage;
	attempts?: number;
	retry(options?: { delaySeconds?: number }): void;
}

export interface LakeIngestOutcome {
	/** Messages to process now (held ones are left out) */
	remaining: LakeQueueMessage[];
	events: number;
	key?: string;
	/** Ids of messages retried because the lake write failed */
	held: string[];
	/** Messages processed without their lake events (attempts exhausted) */
	unwritten: number;
	error?: string;
}

interface Log {
	error(message: string, data?: unknown): void;
	debug(message: string, data?: unknown): void;
}

export async function ingestBatchToLake<M extends LakeQueueMessage>(
	messages: M[],
	bucket: LakeBucket | undefined,
	logger: Log,
	opts: { now?: number; onUnwritten?: (info: { events: number; error: string }) => void } = {},
): Promise<LakeIngestOutcome & { remaining: M[] }> {
	if (!bucket) return { remaining: messages, events: 0, held: [], unwritten: 0 };
	const now = opts.now ?? Date.now();
	const receivedAt = new Date(now).toISOString();
	const clock = clockFrom(now);
	const events: LakeEvent[] = [];
	let error: string | undefined;
	try {
		for (const message of messages) {
			if (!LAKE_MESSAGE_TYPES.has(message.body?.type as MessageType)) continue;
			// MessageProcessor dead-letters these without counting them: the lake must not keep them either
			if (!isValidEnvelope(message.body)) continue;
			// A day whose key is gone (past the keep window) gives null: that view is kept unranked; a storage fault throws
			const own = await lakeEventsOf(message.body, receivedAt, (viewer, day) => hashViewer(bucket, viewer, day, now, clock));
			events.push(...own);
		}
		if (!events.length) return { remaining: messages, events: 0, held: [], unwritten: 0 };
		const key = await writeLakeObject(bucket, events, { now });
		logger.debug('[Lake] Batch written', { key, events: events.length });
		return { remaining: messages, events: events.length, key, held: [], unwritten: 0 };
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
	}

	// Every analytics message is held (or let through on its last attempts): which ones carried events is unknown after a failure
	const candidates = messages.filter((m) => LAKE_MESSAGE_TYPES.has(m.body?.type as MessageType) && isValidEnvelope(m.body));
	const held: string[] = [];
	const heldSet = new Set<M>();
	let unwritten = 0;
	for (const message of candidates) {
		const attempts = message.attempts ?? 1;
		if (attempts <= LAKE_HOLD_ATTEMPTS) {
			message.retry({ delaySeconds: LAKE_HOLD_DELAYS[Math.min(attempts, LAKE_HOLD_DELAYS.length) - 1] ?? 60 });
			held.push(String(message.body?.id ?? ''));
			heldSet.add(message);
		} else {
			unwritten++;
		}
	}
	logger.error('[Lake] Batch not written; analytics messages held for retry', { error, held: held.length, unwritten });
	if (unwritten) opts.onUnwritten?.({ events: unwritten, error: error ?? 'unknown' });
	return { remaining: messages.filter((m) => !heldSet.has(m)), events: 0, held, unwritten, error };
}
