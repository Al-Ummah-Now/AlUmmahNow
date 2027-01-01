/**
 * Privacy (#1255): user ids are stored hashed (uh_<sha256>, shared-types erasure-privacy), in the
 * body and the failure reason, and rows expire after 30 days. A row whose ids were hashed is kept
 * for diagnosis only and cannot be replayed, but for the notice of a new video: whose video it is stands in
 * the search index, checked against the hash. Erasure steps keep the raw id: a failed erasure must
 * still be finished (replay, the admin Errors page's erasure failures).
 *
 * Dead-letter visibility. Each environment's DLQ (al-ummah-now-dlq[-stage|-qa])
 * is consumed by the processor: every message is logged as a structured
 * `[DLQ] Message dead-lettered` error (the alert, searchable in Workers Logs)
 * and kept in the NOTIFICATIONS_DB `dead_letters` table so it can be queried
 * and replayed (POST /dlq/replay) instead of silently expiring in the queue.
 */
import { hashedUserId, hashPersonIds, hashUserIdsInText, OWNERSHIP_TABLE, type NotificationFanoutPayload } from '@al-ummah/shared-types';
import { MessageType, type AlUmmahMessage, type D1Database } from '../types';

/** Bodies above this are stored truncated (and cannot be replayed). */
export const DEAD_LETTER_MAX_BODY = 64 * 1024;
/** Rows older than this are purged by the daily cron. */
export const DEAD_LETTER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export interface DeadLetterInput {
  /** Queue message id of the DLQ delivery. */
  queueMessageId: string;
  dlq: string;
  attempts: number;
  body: unknown;
}

export interface DeadLetterRecord {
  id: string;
  message_id: string | null;
  message_type: number | null;
  type_name: string;
  /**
   * 'admin-jobs' dead letters are retried from admin (the job's Retry), never replayed here.
   * 'review-alerts' are never replayed: a late review alert is noise (the item is in the queue).
   * 'transcode' ones (al-ummah-now-transcode-dlq) name a video: it is transcoded again, the message is not replayed.
   */
  source: 'videos' | 'moderation' | 'admin-jobs' | 'review-alerts' | 'transcode';
  dlq: string;
  attempts: number;
  failure_reason: string | null;
  body_json: string;
  body_truncated: number;
  received_at: number;
  replayed_at: number | null;
  /** 1 when the user ids were hashed at write time (not replayable) */
  ids_hashed?: number;
}

/** Erasure steps: their dead letters keep the raw id so the erasure can still be finished. */
const RAW_ID_TYPES = new Set<number>([MessageType.UserDataErased, MessageType.ContactDataErase, MessageType.ArchiveTitlesErase]);

/** `toDeadLetterRecord` with the user ids hashed (#1255), except for erasure steps. */
export async function toPrivateDeadLetterRecord(input: DeadLetterInput, now: number): Promise<DeadLetterRecord> {
  const type = asMessage(input.body).type;
  if (typeof type === 'number' && RAW_ID_TYPES.has(type)) return { ...toDeadLetterRecord(input, now), ids_hashed: 0 };
  const { record: body, changed } = await hashPersonIds(input.body);
  const record = toDeadLetterRecord({ ...input, body }, now);
  // Ids inside text too (failure reasons, messages), in the body and the reason column
  const bodyJson = await hashUserIdsInText(record.body_json);
  const reason = record.failure_reason === null ? null : await hashUserIdsInText(record.failure_reason);
  const hashed = changed || bodyJson !== record.body_json || reason !== record.failure_reason;
  return { ...record, body_json: bodyJson, failure_reason: reason, ids_hashed: hashed ? 1 : 0 };
}

function asMessage(body: unknown): Partial<AlUmmahMessage> {
  return body && typeof body === 'object' ? (body as Partial<AlUmmahMessage>) : {};
}

export function toDeadLetterRecord(input: DeadLetterInput, now: number): DeadLetterRecord {
  const message = asMessage(input.body);
  const type = typeof message.type === 'number' ? message.type : null;
  let json: string;
  try {
    json = JSON.stringify(input.body ?? null) ?? 'null';
  } catch {
    json = JSON.stringify(String(input.body));
  }
  const truncated = json.length > DEAD_LETTER_MAX_BODY;
  const transcode = input.dlq.includes('transcode-dlq');
  const kind = (input.body as { kind?: unknown } | null)?.kind;
  const kindName = typeof kind === 'string' && kind ? kind.slice(0, 60) : 'unknown';
  const typeName = type !== null ? (MessageType[type] ?? String(type)) : typeof message.type === 'string' && message.type ? message.type : kindName;
  return {
    id: input.queueMessageId,
    message_id: typeof message.id === 'string' ? message.id : null,
    message_type: type,
    type_name: transcode && kindName !== 'unknown' ? kindName : typeName,
    source: transcode ? 'transcode' : type === MessageType.ModerationScan ? 'moderation' : type === MessageType.AdminJob ? 'admin-jobs' : type === MessageType.ReviewAlert ? 'review-alerts' : 'videos',
    dlq: input.dlq,
    attempts: input.attempts,
    failure_reason: typeof message.failureReason === 'string' ? message.failureReason.slice(0, 1000) : null,
    body_json: truncated ? json.slice(0, DEAD_LETTER_MAX_BODY) : json,
    body_truncated: truncated ? 1 : 0,
    received_at: now,
    replayed_at: null,
  };
}

/** Insert (idempotent on the queue message id, so a DLQ redelivery is not stored twice). */
export async function storeDeadLetter(db: D1Database, record: DeadLetterRecord): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO dead_letters
         (id, message_id, message_type, type_name, source, dlq, attempts, failure_reason, body_json, body_truncated, received_at, replayed_at, ids_hashed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(
      record.id,
      record.message_id,
      record.message_type,
      record.type_name,
      record.source,
      record.dlq,
      record.attempts,
      record.failure_reason,
      record.body_json,
      record.body_truncated,
      record.received_at,
      record.ids_hashed ?? 0
    )
    .run();
}

export async function listDeadLetters(
  db: D1Database,
  opts: { limit?: number; includeReplayed?: boolean } = {}
): Promise<DeadLetterRecord[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
  const where = opts.includeReplayed ? '' : 'WHERE replayed_at IS NULL';
  const result = await db.prepare(`SELECT * FROM dead_letters ${where} ORDER BY received_at DESC LIMIT ?`).bind(limit).all<DeadLetterRecord>();
  return result.results ?? [];
}

/** The payload of a new video's notice to subscribers; null for any other message. */
export function newVideoNotice(record: Pick<DeadLetterRecord, 'message_type' | 'body_json'>): NotificationFanoutPayload | null {
  if (record.message_type !== MessageType.NotificationFanout) return null;
  try {
    const payload = (JSON.parse(record.body_json) as { payload?: NotificationFanoutPayload } | null)?.payload;
    return payload?.kind === 'new_video' && typeof payload.entityId === 'string' && payload.entityId ? payload : null;
  } catch {
    return null;
  }
}

/** The message with its one hashed id, whoever's video it is, back in place; null when the index does not have that person. */
async function withUploader(row: DeadLetterRecord, search: D1Database | undefined): Promise<DeadLetterRecord | null> {
  const video = newVideoNotice(row);
  if (!video || !search) return null;
  const owner = await search.prepare(`SELECT owner_id FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ? AND is_deleted = 0`).bind(video.entityId).first<{ owner_id: string | null }>();
  if (!owner?.owner_id) return null;
  const body = row.body_json.split(await hashedUserId(owner.owner_id)).join(owner.owner_id);
  return /uh_[0-9a-f]{32}/.test(body) ? null : { ...row, body_json: body };
}

export type ReplayOutcome =
  | { status: 'replayed'; messageId: string | null }
  | { status: 'not_found' | 'already_replayed' | 'not_replayable'; reason?: string };

/**
 * Re-send one stored dead letter to the processor's own queue (MESSAGE_QUEUE).
 * The row is claimed first (replayed_at set only if still NULL), so two
 * concurrent replays cannot both send. Moderation scans are not replayable:
 * the processor has no producer binding for the moderation queue.
 */
export async function replayDeadLetter(
  db: D1Database,
  queue: { send: (message: AlUmmahMessage) => Promise<void> } | undefined,
  id: string,
  now = Date.now(),
  search?: D1Database
): Promise<ReplayOutcome> {
  let row = await db.prepare('SELECT * FROM dead_letters WHERE id = ?').bind(id).first<DeadLetterRecord>();
  if (!row) return { status: 'not_found' };
  if (row.replayed_at !== null && row.replayed_at !== undefined) return { status: 'already_replayed' };
  if (row.source !== 'videos') return { status: 'not_replayable', reason: 'only videos-queue messages can be replayed' };
  if (row.body_truncated) return { status: 'not_replayable', reason: 'body was truncated' };
  if (row.ids_hashed) row = await withUploader(row, search);
  if (!row) return { status: 'not_replayable', reason: 'user ids are stored hashed (privacy)' };
  if (!queue) return { status: 'not_replayable', reason: 'MESSAGE_QUEUE not bound' };

  let body: AlUmmahMessage;
  try {
    body = JSON.parse(row.body_json) as AlUmmahMessage;
  } catch {
    return { status: 'not_replayable', reason: 'body is not valid JSON' };
  }
  if (!body || typeof body !== 'object' || typeof body.type !== 'number' || !body.id) {
    return { status: 'not_replayable', reason: 'body is not a queue message' };
  }

  const claim = await db.prepare('UPDATE dead_letters SET replayed_at = ? WHERE id = ? AND replayed_at IS NULL').bind(now, id).run();
  const changes = (claim.meta as { changes?: number } | undefined)?.changes;
  if (changes === 0) return { status: 'already_replayed' };

  // Drop the failure bookkeeping so the replay starts with a clean retry budget.
  const clean: AlUmmahMessage = { ...body };
  delete clean.failureReason;
  delete clean.failedAt;
  delete clean.retryCount;
  try {
    await queue.send(clean);
  } catch (error) {
    // Release the claim so the replay can be tried again.
    await db.prepare('UPDATE dead_letters SET replayed_at = NULL WHERE id = ?').bind(id).run();
    throw error;
  }
  return { status: 'replayed', messageId: body.id };
}

export async function purgeExpiredDeadLetters(db: D1Database, now = Date.now()): Promise<number> {
  const result = await db.prepare('DELETE FROM dead_letters WHERE received_at < ?').bind(now - DEAD_LETTER_RETENTION_MS).run();
  return (result.meta as { changes?: number } | undefined)?.changes ?? 0;
}

export interface DeadLetterFacts {
  id: string;
  source: DeadLetterRecord['source'];
  /** The admin job a dead-lettered AdminJob delivery belonged to (payload.jobId) */
  jobId: string | null;
  /** The review a dead-lettered check was for (payload.reviewId): the item closes once that has a result */
  reviewId?: string;
  /** The video (or upload form) a dead-lettered category suggestion was for: the item closes once that has one */
  categorySubject?: string;
  replayed: boolean;
}

const REVIEW_SCANS: ReadonlyArray<number | null> = [MessageType.VideoReviewScan, MessageType.ImageReviewScan];

/** An id in a stored message's payload; a truncated body is searched for it. */
export function payloadId(bodyJson: string, field: 'jobId' | 'reviewId' | 'subjectId'): string | null {
  try {
    const id = (JSON.parse(bodyJson) as { payload?: Record<string, unknown> } | null)?.payload?.[field];
    return typeof id === 'string' ? id : null;
  } catch {
    return bodyJson.match(new RegExp(`"${field}":"([^"]{1,100})"`))?.[1] ?? null;
  }
}

/**
 * What the admin-api needs-action sweep needs to close an item by itself (#2198): the admin job of an
 * AdminJob dead letter (it closes once that job succeeds), the review of a dead-lettered check (it closes
 * once that review has a result), the subject of a category suggestion and whether a message was replayed. Ids no longer stored (expired) are left out.
 */
export async function describeDeadLetters(db: D1Database, ids: string[]): Promise<DeadLetterFacts[]> {
  if (!ids.length) return [];
  const rows = await db
    .prepare(`SELECT id, message_type, source, body_json, replayed_at FROM dead_letters WHERE id IN (${ids.map(() => '?').join(', ')})`)
    .bind(...ids)
    .all<Pick<DeadLetterRecord, 'id' | 'message_type' | 'source' | 'body_json' | 'replayed_at'>>();
  return (rows.results ?? []).map((row) => {
    const jobId = row.source === 'admin-jobs' ? payloadId(row.body_json, 'jobId') : null;
    const reviewId = REVIEW_SCANS.includes(row.message_type) ? payloadId(row.body_json, 'reviewId') : null;
    const categorySubject = row.message_type === MessageType.CategorySuggest ? payloadId(row.body_json, 'subjectId') : null;
    return { id: row.id, source: row.source, jobId, ...(reviewId ? { reviewId } : {}), ...(categorySubject ? { categorySubject } : {}), replayed: row.replayed_at !== null && row.replayed_at !== undefined };
  });
}
