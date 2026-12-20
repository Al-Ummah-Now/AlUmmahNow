/**
 * Queue messages of several tenants share the queues. A tenant's message travels as
 * `{ __aunTenant, v, body }`; Al Ummah Now's stays as it is, so messages in flight keep working.
 */
import { DEFAULT_TENANT_ID } from '../registry.ts';
import type { TenantId } from '../types.ts';

const VERSION = 1;

interface Envelope {
  __aunTenant: TenantId;
  v: number;
  body: unknown;
}

const isEnvelope = (body: unknown): body is Envelope =>
  typeof body === 'object' && body !== null && typeof (body as Envelope).__aunTenant === 'string' && (body as Envelope).v === VERSION;

export const wrapBody = (tenantId: TenantId, body: unknown): Envelope => ({ __aunTenant: tenantId, v: VERSION, body });

/** The envelope is an object, so a text body travels as JSON and a bytes one as a structured clone. */
export function wrapOptions<O extends { contentType?: string }>(options: O | undefined): O | undefined {
  if (options?.contentType === 'text') return { ...options, contentType: 'json' };
  if (options?.contentType === 'bytes') return { ...options, contentType: 'v8' };
  return options;
}

export interface QueueMessageLike {
  id: string;
  timestamp?: Date;
  attempts?: number;
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatchLike {
  queue: string;
  messages: readonly QueueMessageLike[];
  ackAll?(): void;
  retryAll?(options?: { delaySeconds?: number }): void;
}

export interface TenantBatch {
  tenantId: TenantId;
  batch: QueueBatchLike;
  /** Settles what the handler left undecided: acked when it returned, retried when it threw. */
  settle(failed: boolean): void;
}

/**
 * One batch per tenant, in order of each one's first message. A batch of Al Ummah Now's messages alone is
 * the original, untouched. Acks and retries go to the original messages.
 */
export function splitBatch(batch: QueueBatchLike): TenantBatch[] {
  if (!batch.messages.some((m) => isEnvelope(m.body))) return [{ tenantId: DEFAULT_TENANT_ID, batch, settle: () => undefined }];
  const groups = new Map<TenantId, QueueMessageLike[]>();
  const decided = new Set<QueueMessageLike>();
  for (const original of batch.messages) {
    const envelope = isEnvelope(original.body) ? original.body : null;
    const message: QueueMessageLike = {
      id: original.id,
      timestamp: original.timestamp,
      attempts: original.attempts,
      body: envelope ? envelope.body : original.body,
      ack: () => {
        decided.add(message);
        original.ack();
      },
      retry: (options) => {
        decided.add(message);
        original.retry(options);
      },
    };
    const tenantId = envelope ? envelope.__aunTenant : DEFAULT_TENANT_ID;
    groups.set(tenantId, [...(groups.get(tenantId) ?? []), message]);
  }
  return [...groups].map(([tenantId, messages]) => {
    const undecided = () => messages.filter((m) => !decided.has(m));
    return {
      tenantId,
      batch: {
        queue: batch.queue,
        messages,
        ackAll: () => undecided().forEach((m) => m.ack()),
        retryAll: (options) => undecided().forEach((m) => m.retry(options)),
      },
      settle: (failed) => undecided().forEach((m) => (failed ? m.retry() : m.ack())),
    };
  });
}
