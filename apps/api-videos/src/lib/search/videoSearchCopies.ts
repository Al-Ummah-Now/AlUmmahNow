/**
 * The fields GET /api/videos/search ranks videos by, kept in SEARCH_DB for every location, so a search
 * reads from R2 only the videos of the page it returns (#864). The search index cannot stand in for
 * them: it has the first 300 characters of a description, and a match further on counts too.
 *
 * Table: video_search_copies (migrations/search/0184). The first search that meets a video reads its
 * record and keeps the copy. A copy is used only while the video's ownership row has not moved on:
 *  - every write of the record gives the row a newer version;
 *  - the view counter raises the row's views without a version, so views come from the row once it
 *    rises above what it held when the record was read;
 *  - a row that says hidden or deleted sends the search to the record.
 * The row is read before the record, so a copy never carries a newer version than its content.
 *
 * A copy only decides the order and the count. What is shown is read from the record (videoSearch.ts).
 */
import { OWNERSHIP_TABLE, r2Version, type SearchDb } from '@al-ummah/shared-types';
import { logger } from '../logger';
import R2Repository from '../r2Repo';
import type { Video } from '../types';
import { repairedVersionSql } from './ownership';
import type { z } from 'zod';

type VideoRecord = z.infer<typeof Video>;

const COPIED_FIELDS = [
  'id', 'title', 'description', 'views', 'dateCreated', 'channelId', 'userId',
  // isVideoRemoved, privacy and the schedule filter
  'isPublic', 'isDeleted', 'isHidden', 'markedForDeletion', 'scheduledPublishStatus',
  // isShort and the live filter
  'isLive', 'format', 'duration', 'width', 'height',
] as const;

/** The part of a video record a search ranks by. */
export type RankedVideo = Pick<VideoRecord, Extract<(typeof COPIED_FIELDS)[number], keyof VideoRecord>>;

export interface SearchCandidate {
  /** The video's R2 key */
  key: string;
  video: RankedVideo;
  /** The stored record itself, once it was read in this request */
  record?: VideoRecord;
}

/** D1 takes 100 bound values per statement. */
const IDS_PER_QUERY = 90;
const COPIES_PER_BATCH = 25;
/** A longer copy is not kept: its record is read each time. */
const MAX_COPY_CHARS = 100_000;

interface CopyRow {
  id: string;
  row_version: number;
  row_views: number;
  withdrawn: number;
  version: number | null;
  index_views: number | null;
  record: string | null;
}

function copyOf(video: VideoRecord): RankedVideo {
  return Object.fromEntries(COPIED_FIELDS.map((field) => [field, (video as Record<string, unknown>)[field]])) as RankedVideo;
}

/** Null when the copy cannot stand in for the record. */
function usableCopy(row: CopyRow | undefined): RankedVideo | null {
  if (!row?.record || row.withdrawn || !(row.row_version > 0) || Number(row.version) < row.row_version) return null;
  try {
    const video = JSON.parse(row.record) as RankedVideo;
    return row.row_views > Number(row.index_views) ? { ...video, views: Math.max(video.views || 0, row.row_views) } : video;
  } catch {
    return null;
  }
}

async function copyRows(db: SearchDb, ids: string[]): Promise<Map<string, CopyRow>> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) chunks.push(ids.slice(i, i + IDS_PER_QUERY));
  const pages = await Promise.all(chunks.map((some) => db.prepare(
    `SELECT o.id, ${repairedVersionSql('o')} AS row_version, o.views AS row_views, (o.is_hidden = 1 OR o.is_deleted = 1) AS withdrawn,
            c.version, c.index_views, c.record
     FROM ${OWNERSHIP_TABLE} o LEFT JOIN video_search_copies c ON c.video_id = o.id
     WHERE o.kind = 'video' AND o.id IN (${some.map(() => '?').join(', ')})`,
  ).bind(...some).all<CopyRow>()));
  return new Map(pages.flatMap((page) => page.results ?? []).map((row) => [row.id, row]));
}

interface NewCopy { id: string; version: number; indexViews: number; record: string }

/** Only for a video that still has its index row: a copy written after that row went would have nothing to remove it. */
async function keepCopies(db: SearchDb, copies: NewCopy[]): Promise<void> {
  for (let i = 0; i < copies.length; i += COPIES_PER_BATCH) {
    await db.batch(copies.slice(i, i + COPIES_PER_BATCH).map(({ id, version, indexViews, record }) => db.prepare(
      `INSERT INTO video_search_copies (video_id, version, index_views, record)
       SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ?1)
       ON CONFLICT (video_id) DO UPDATE SET version = excluded.version, index_views = excluded.index_views, record = excluded.record
       WHERE excluded.version >= video_search_copies.version`,
    ).bind(id, version, indexViews, record)));
  }
}

/**
 * The videos of `ids`, in that order, without those that have no record. Reads from R2 only the ones
 * without a current copy; all of them when SEARCH_DB cannot answer.
 */
export async function loadSearchCandidates(options: {
  bucket: R2Bucket;
  db: SearchDb | undefined;
  ids: string[];
  waitUntil: ((promise: Promise<unknown>) => void) | null;
}): Promise<SearchCandidate[]> {
  const { bucket, db, ids } = options;
  const repo = new R2Repository<VideoRecord>(bucket);
  let rows = new Map<string, CopyRow>();
  try {
    if (db) rows = await copyRows(db, ids);
  } catch (error) {
    logger.warn('[VideoSearch] Stored copies unavailable, reading the records', { error: error instanceof Error ? error.message : String(error) });
  }

  const fresh: NewCopy[] = [];
  const loaded = await Promise.all(ids.map(async (key): Promise<SearchCandidate | null> => {
    const row = rows.get(key);
    const copy = usableCopy(row);
    if (copy) return { key, video: copy };
    let version = 0;
    const record = await repo.getObject(key, { onRead: (object) => { version = r2Version(object) ?? 0; } });
    if (!record) return null;
    if (row && !row.withdrawn && row.row_version > 0) {
      const json = JSON.stringify(copyOf(record));
      if (json.length <= MAX_COPY_CHARS) fresh.push({ id: key, version: Math.max(version, row.row_version), indexViews: row.row_views, record: json });
    }
    return { key, video: record, record };
  }));

  if (db && fresh.length > 0) {
    const kept = keepCopies(db, fresh).catch((error) => logger.warn('[VideoSearch] Copies not kept', { error: error instanceof Error ? error.message : String(error) }));
    if (options.waitUntil) options.waitUntil(kept);
    else await kept;
  }
  return loaded.filter((candidate) => candidate !== null);
}
