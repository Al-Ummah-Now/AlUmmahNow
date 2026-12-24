/**
 * The video tallies of lib/videoTallies.ts in SEARCH_DB, shared by every location
 * (analytics_video_tallies, migrations/search/0185): the first analytics request of a location reads
 * them instead of every video record of the channel. Written by the requests that read a record, and by
 * the ownership index pass, which reads every record anyway, so a channel nobody asked about has them too.
 */
import { OWNERSHIP_TABLE, type SearchDb, type SearchStatement } from '@al-ummah/shared-types';
import { type AnalyticsVideo, tallyOf } from '../analytics';

export interface KeptVideo {
  /** R2 `uploaded` time (ms) of the record */
  version: number;
  /** The index row's views when the record was read */
  indexViews: number;
  readAt: number;
  /** Null: the index has a row, but there is no record */
  video: AnalyticsVideo | null;
}

/** What is kept of a record: numbers and what a list shows, not who reacted or what they wrote. */
export function keptFields(video: AnalyticsVideo): AnalyticsVideo {
  const { id, title, titleLocalized, userId, channelId, thumbnailUrl, dateCreated, views, isDeleted } = video;
  return { id, title, titleLocalized, userId, channelId, thumbnailUrl, dateCreated, views, isDeleted, tally: tallyOf(video) };
}

const IDS_PER_QUERY = 200;
const WRITES_PER_BATCH = 25;
/** A longer tally is not kept: its record is read each time. */
const MAX_TALLY_CHARS = 500_000;

interface TallyRow { video_id: string; version: number; index_views: number; read_at: number; video: string }

/** The kept tallies of `ids`, whatever their version. */
export async function readTallies(db: SearchDb, ids: string[]): Promise<Map<string, KeptVideo>> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) chunks.push(ids.slice(i, i + IDS_PER_QUERY));
  const pages = await Promise.all(chunks.map((some) => db.prepare(
    'SELECT video_id, version, index_views, read_at, video FROM analytics_video_tallies WHERE video_id IN (SELECT value FROM json_each(?))',
  ).bind(JSON.stringify(some)).all<TallyRow>()));
  return new Map(pages.flatMap((page) => page.results ?? []).map((row) => [row.video_id, {
    version: Number(row.version), indexViews: Number(row.index_views), readAt: Number(row.read_at), video: JSON.parse(row.video) as AnalyticsVideo | null,
  }]));
}

/** Null when the tally is too long to keep. Only for a video with an index row: nothing would remove another's tally. */
export function tallyStatement(db: SearchDb, id: string, kept: KeptVideo): SearchStatement | null {
  const video = JSON.stringify(kept.video);
  if (video.length > MAX_TALLY_CHARS) return null;
  return db.prepare(
    `INSERT INTO analytics_video_tallies (video_id, version, index_views, read_at, video)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM ${OWNERSHIP_TABLE} WHERE kind = 'video' AND id = ?1)
     ON CONFLICT (video_id) DO UPDATE SET version = excluded.version, index_views = excluded.index_views, read_at = excluded.read_at, video = excluded.video
     WHERE excluded.version >= analytics_video_tallies.version`,
  ).bind(id, kept.version, kept.indexViews, kept.readAt, video);
}

export async function writeTallies(db: SearchDb, tallies: Array<[id: string, kept: KeptVideo]>): Promise<void> {
  const statements = tallies.map(([id, kept]) => tallyStatement(db, id, kept)).filter((statement) => statement !== null);
  for (let i = 0; i < statements.length; i += WRITES_PER_BATCH) await db.batch(statements.slice(i, i + WRITES_PER_BATCH));
}

/**
 * For the ownership index pass, called before it reads the records of one page: gives the statement that
 * keeps the tally of a record it read, or null when the kept one is of that version already.
 */
export async function tallyPass(db: SearchDb, ids: string[], now: number): Promise<(id: string, record: unknown, version: number) => SearchStatement | null> {
  const known = new Map<string, { views: number; version: number | null }>();
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
    const { results } = await db.prepare(
      `SELECT o.id, o.views, t.version FROM ${OWNERSHIP_TABLE} o LEFT JOIN analytics_video_tallies t ON t.video_id = o.id
       WHERE o.kind = 'video' AND o.id IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(ids.slice(i, i + IDS_PER_QUERY))).all<{ id: string; views: number; version: number | null }>();
    for (const row of results ?? []) known.set(row.id, row);
  }
  return (id, record, version) => {
    const row = known.get(id);
    if (!version || (row?.version ?? 0) >= version) return null;
    const video = record as AnalyticsVideo;
    return tallyStatement(db, id, { version, indexViews: Number(row?.views ?? video.views) || 0, readAt: now, video: keptFields(video) });
  };
}
