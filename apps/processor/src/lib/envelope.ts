import type { AlUmmahMessage } from '../types';

/**
 * The queue message envelope every handler relies on: an id safe to use in keys, a numeric type,
 * a parseable timestamp and an object payload. MessageProcessor rejects (and dead-letters) a
 * message that fails it, so the analytics lake skips the same messages (lake/ingest.ts).
 */
export function isValidEnvelope(message: unknown): message is AlUmmahMessage {
	const m = message as Partial<AlUmmahMessage> | null | undefined;
	return Boolean(
		m &&
			typeof m.id === 'string' &&
			/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(m.id) &&
			!m.id.includes('::') &&
			Number.isSafeInteger(m.type) &&
			(typeof m.timestamp === 'number' || (typeof m.timestamp === 'string' && m.timestamp.length <= 40)) &&
			Number.isFinite(new Date(m.timestamp as string | number).getTime()) &&
			m.payload &&
			typeof m.payload === 'object' &&
			!Array.isArray(m.payload) &&
			(m.retryCount === undefined || (Number.isSafeInteger(m.retryCount) && (m.retryCount as number) >= 0)),
	);
}
