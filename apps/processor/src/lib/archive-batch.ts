/**
 * The queue-message archive, one object per queue batch (#1922). One R2 write per message was the largest
 * cost of analytics: every view, watch-time and retention beacon was its own object.
 *
 * `<YYYY-MM-DD>T<HH-mm-ss>.batch-<uuid>`: the scrubbed records (archive-record.ts), one JSON object per
 * line. The key keeps the day prefix the archive's retention lists by, and the object carries the same
 * privacy and titles stamps as a single copy.
 *
 * A view carries its video's title for the live counters only; the archive keeps the video id, so the title
 * is left out here and a view needs no owner index row.
 *
 * Three kinds of message keep an object of their own:
 * - one with a creator's titles: an erasure finds and rewrites it by key (erasure/archive-titles.ts);
 * - client analytics: the archive is their only store, so a failed write must retry that message;
 * - erasure steps, which are the record that an erasure ran.
 */
import { ARCHIVE_PRIVACY_VERSION, ARCHIVE_TITLES_VERSION } from '@al-ummah/shared-types';
import type { ArchiveEntry } from './archive-record';
import { MessageType, type AlUmmahMessage } from '../types';

const OWN_OBJECT: ReadonlySet<MessageType> = new Set([
  MessageType.ClientAnalyticsEvent,
  MessageType.UserDataErased,
  MessageType.ContactDataErase,
  MessageType.ArchiveTitlesErase,
]);

export function archivesInBatch(type: MessageType, entry: Pick<ArchiveEntry, 'titleSubjects' | 'titlesRedacted'>): boolean {
  return !OWN_OBJECT.has(type) && !entry.titlesRedacted && entry.titleSubjects.length === 0;
}

/** The message as the batch archive takes it: a view without its video's title. */
export function forBatchArchive(message: AlUmmahMessage): AlUmmahMessage {
  if (message.type !== MessageType.VideoView || !message.payload || typeof message.payload !== 'object') return message;
  const payload = Object.fromEntries(Object.entries(message.payload).filter(([key]) => !key.startsWith('videoTitle')));
  return { ...message, payload } as AlUmmahMessage;
}

interface PutBucket {
  put(key: string, body: string, options?: Record<string, unknown>): Promise<unknown>;
}

export class ArchiveBatch {
  private records: Record<string, unknown>[] = [];

  get size(): number {
    return this.records.length;
  }

  add(record: Record<string, unknown>): void {
    this.records.push(record);
  }

  /** Writes what was collected and empties the batch, whether or not the write works. */
  async write(bucket: unknown, now = new Date(), id: string = crypto.randomUUID()): Promise<string> {
    const records = this.records;
    this.records = [];
    const key = `${now.toISOString().slice(0, 19).replaceAll(':', '-')}.batch-${id}`;
    await (bucket as PutBucket).put(key, records.map((record) => JSON.stringify(record)).join('\n') + '\n', {
      httpMetadata: { contentType: 'application/x-ndjson' },
      customMetadata: { messageType: 'Batch', messages: String(records.length), privacy: ARCHIVE_PRIVACY_VERSION, titles: ARCHIVE_TITLES_VERSION },
    });
    return key;
  }
}
