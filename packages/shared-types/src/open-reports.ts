/**
 * Which videos have a report that waits for a decision (new or being reviewed): `open_report_videos` in the search
 * database, beside the videos and channels without ads, so opening a video asks one database (docs/features/ads.md).
 *
 * REPORTS_DB is what is true. Each change asks it again for that one video, and admin-api's 5-minute run puts right what
 * was missed and writes down when it was done. Whoever removes a video asks once more afterwards, so a report filed
 * in between is never lost, whatever the clocks say; at worst a video has no ads for some minutes longer.
 */
import type { D1Database } from './d1';

const OPEN = `status IN ('pending', 'reviewing') AND entity_type = 'video'`;
/** By its index, or the planner reads every report about a video ever filed */
const OPEN_VIDEOS = `SELECT DISTINCT entity_id AS id FROM reports INDEXED BY idx_reports_open_entity WHERE ${OPEN}`;
/** Ids in one statement */
const CHUNK = 5_000;
/** The run is every 5 minutes. With none for this long the copy is not believed: no ads beside any video */
export const OPEN_REPORTS_MAX_AGE_MS = 20 * 60_000;

/** After a report about a video was filed or decided. Throws when a database can't be asked. */
export async function noteOpenReport(reports: D1Database, search: D1Database, videoId: string): Promise<boolean> {
  const isOpen = async () => !!(await reports.prepare(`SELECT 1 AS found FROM reports WHERE ${OPEN} AND entity_id = ? LIMIT 1`).bind(videoId).first());
  if (!(await isOpen())) {
    await search.prepare('DELETE FROM open_report_videos WHERE video_id = ?').bind(videoId).run();
    if (!(await isOpen())) return false;
  }
  await search.prepare('INSERT INTO open_report_videos (video_id) VALUES (?) ON CONFLICT (video_id) DO NOTHING').bind(videoId).run();
  return true;
}

/** Makes the copy the same as REPORTS_DB, and writes down that it did. Of the copy, writes only what differs. */
export async function syncOpenReports(reports: D1Database, search: D1Database, now: number = Date.now()): Promise<{ added: number; removed: number }> {
  const ids = async (db: D1Database, sql: string) => new Set(((await db.prepare(sql).all<{ id: string }>()).results ?? []).map((r) => r.id));
  const write = async (list: string[], sql: string) => {
    for (let i = 0; i < list.length; i += CHUNK) await search.prepare(sql).bind(JSON.stringify(list.slice(i, i + CHUNK))).run();
  };
  const add = (list: string[]) => write(list, 'INSERT INTO open_report_videos (video_id) SELECT value FROM json_each(?) WHERE true ON CONFLICT (video_id) DO NOTHING');
  // The copy first: what is filed between the two reads is then only ever added
  const copy = await ids(search, 'SELECT video_id AS id FROM open_report_videos');
  const open = await ids(reports, OPEN_VIDEOS);
  const added = [...open].filter((id) => !copy.has(id));
  const removed = [...copy].filter((id) => !open.has(id));
  await add(added);
  if (removed.length) {
    await write(removed, 'DELETE FROM open_report_videos WHERE video_id IN (SELECT value FROM json_each(?))');
    const again = await ids(reports, OPEN_VIDEOS);
    await add(removed.filter((id) => again.has(id)));
  }
  await search.prepare('INSERT INTO open_report_sync (id, last_run_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET last_run_at = excluded.last_run_at').bind(now).run();
  return { added: added.length, removed: removed.length };
}

/** When the last complete run began (epoch ms); null before the first one */
export async function lastOpenReportsRun(search: D1Database): Promise<number | null> {
  return (await search.prepare('SELECT last_run_at FROM open_report_sync WHERE id = 1').first<{ last_run_at: number }>())?.last_run_at ?? null;
}
