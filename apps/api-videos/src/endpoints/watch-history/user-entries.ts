import { watchEntryFields } from "../../lib/answerFields";
import R2Repository from "../../lib/r2Repo";
import type { WatchHistoryEntry } from "@al-ummah/shared-types";

/** Newest entries considered per user; far more than anyone scrolls through. */
const MAX_ENTRIES = 5000;
/** Entries read at once. */
const READ_BATCH = 100;

/**
 * Watch history entries, keyed `${userId}:${videoId}`. Each write also stores what lists sort and
 * filter by as R2 metadata, in the same put, so a listing of the user's prefix answers "which
 * entries, in what order" without reading them (#244).
 */
export class WatchHistoryRepository extends R2Repository<WatchHistoryEntry> {
  protected override metadataOf(entry: WatchHistoryEntry): Record<string, string> {
    return {
      watched: entry.lastWatchedAt,
      percent: String(entry.percentageWatched ?? 0),
      completed: entry.completed ? "1" : "0",
    };
  }
}

/** An entry as the listing knows it. */
export interface WatchHistoryRow {
  id: string;
  lastWatchedAt: string;
  percentageWatched: number;
  completed: boolean;
  /** Set when the entry had to be read: written before its metadata was stored */
  entry?: WatchHistoryEntry;
}

function rowOf(id: string, metadata: Record<string, string> | undefined): WatchHistoryRow | null {
  if (!metadata?.watched) return null;
  return { id, lastWatchedAt: metadata.watched, percentageWatched: Number(metadata.percent) || 0, completed: metadata.completed === "1" };
}

async function inBatches<T, R>(items: T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += READ_BATCH) out.push(...(await Promise.all(items.slice(i, i + READ_BATCH).map(read))));
  return out;
}

/**
 * The user's history as rows, unsorted. An R2 prefix listing returns only this user's entries
 * regardless of how many other users exist.
 */
export async function listWatchHistoryRows(bucket: R2Bucket, userId: string): Promise<WatchHistoryRow[]> {
  const listed: Array<{ id: string; row: WatchHistoryRow | null }> = [];
  let cursor: string | undefined;
  do {
    // With metadata a page may hold fewer objects than asked for: `truncated` alone says whether more follow
    const page: R2Objects = await bucket.list({ prefix: `${userId}:`, cursor, limit: 1000, include: ["customMetadata"] });
    for (const object of page.objects) listed.push({ id: object.key, row: rowOf(object.key, object.customMetadata) });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && listed.length < MAX_ENTRIES);

  const repo = new WatchHistoryRepository(bucket);
  const rows = await inBatches(listed.slice(0, MAX_ENTRIES), async ({ id, row }) => {
    if (row) return row;
    const entry = await repo.getObject(id);
    if (!entry || entry.userId !== userId) return null;
    return { id, lastWatchedAt: entry.lastWatchedAt, percentageWatched: entry.percentageWatched ?? 0, completed: entry.completed === true, entry };
  });
  return rows.filter((row): row is WatchHistoryRow => row !== null);
}

/** The rows' entries, in the rows' order; one deleted since the listing is left out. */
export async function readWatchHistoryEntries(bucket: R2Bucket, rows: WatchHistoryRow[]): Promise<WatchHistoryEntry[]> {
  const repo = new WatchHistoryRepository(bucket);
  const entries = await inBatches(rows, async (row) => row.entry ?? (await repo.getObject(row.id)));
  return entries.filter((entry): entry is WatchHistoryEntry => entry !== null).map(watchEntryFields);
}
