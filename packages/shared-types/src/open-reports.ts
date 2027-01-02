/**
 * Which videos have a report that waits for a decision (new or being reviewed): `open_report_videos` in the search
 * database, beside the videos and channels without ads, so opening a video asks one database (docs/features/ads.md).
 *
 * REPORTS_DB is what is true. Each change asks it again for that one video, and admin-api's 5-minute run puts right what
 * was missed. Of two at the same moment, a look that began earlier never removes what a later one found; at worst a
 * video has no ads for some minutes longer.
 */
import type { D1Database } from './d1';

const OPEN = `status IN ('pending', 'reviewing') AND entity_type = 'video'`;
/** Ids in one statement */
const CHUNK = 5_000;

/** After a report about a video was filed or decided. Throws when a database can't be asked. */
export async function noteOpenReport(reports: D1Database, search: D1Database, videoId: string, now: number = Date.now()): Promise<boolean> {
  const open = !!(await reports.prepare(`SELECT 1 AS found FROM reports WHERE ${OPEN} AND entity_id = ? LIMIT 1`).bind(videoId).first());
  await (open
    ? search.prepare('INSERT INTO open_report_videos (video_id, seen_at) VALUES (?, ?) ON CONFLICT (video_id) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)').bind(videoId, now)
    : search.prepare('DELETE FROM open_report_videos WHERE video_id = ? AND seen_at <= ?').bind(videoId, now)
  ).run();
  return open;
}

/** Makes the copy the same as REPORTS_DB. Writes only what differs. */
export async function syncOpenReports(reports: D1Database, search: D1Database, now: number = Date.now()): Promise<{ added: number; removed: number }> {
  const ids = async (db: D1Database, sql: string) => new Set(((await db.prepare(sql).all<{ id: string }>()).results ?? []).map((r) => r.id));
  // The copy first: what is filed between the two reads is then only ever added
  const copy = await ids(search, 'SELECT video_id AS id FROM open_report_videos');
  const open = await ids(reports, `SELECT DISTINCT entity_id AS id FROM reports WHERE ${OPEN}`);
  const added = [...open].filter((id) => !copy.has(id));
  const removed = [...copy].filter((id) => !open.has(id));
  const write = async (list: string[], sql: string) => {
    for (let i = 0; i < list.length; i += CHUNK) await search.prepare(sql).bind(JSON.stringify(list.slice(i, i + CHUNK)), now).run();
  };
  await write(added, 'INSERT INTO open_report_videos (video_id, seen_at) SELECT value, ?2 FROM json_each(?1) WHERE true ON CONFLICT (video_id) DO NOTHING');
  await write(removed, 'DELETE FROM open_report_videos WHERE video_id IN (SELECT value FROM json_each(?1)) AND seen_at <= ?2');
  return { added: added.length, removed: removed.length };
}
