/**
 * #191 (IDX-02): the index status page's total comes from the maintained count (one row), never
 * from reading or counting the videos, and odd index objects do not fail the status.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryR2 } from './r2-fake';
import { getIndexStats } from '../src/lib/initializeIndices';

const MIGRATIONS = join(__dirname, '..', '..', 'api-videos', 'migrations', 'search');

function sqlite() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
  const sqls: string[] = [];
  const prepare = (sql: string) => {
    sqls.push(sql);
    let params: unknown[] = [];
    const st: any = {
      bind: (...v: unknown[]) => ((params = v), st),
      all: async () => ({ results: raw.prepare(sql).all(...(params as any[])).map((r) => ({ ...r })) }),
    };
    return st;
  };
  return { raw, prepare, sqls };
}

function addVideo(raw: DatabaseSync, id: string, visible: 0 | 1) {
  raw.prepare("INSERT INTO search_videos (id, channel_id, visible, payload) VALUES (?, 'ch', ?, '{}')").run(id, visible);
}

describe('index status (#191)', () => {
  it('reports the visible-video count kept by triggers, with one query that reads no video', async () => {
    const db = sqlite();
    for (let i = 0; i < 30; i++) addVideo(db.raw, `v${i}`, i % 3 === 0 ? 0 : 1);
    db.raw.prepare("UPDATE search_videos SET visible = 1 WHERE id = 'v0'").run();
    db.raw.prepare("UPDATE search_videos SET visible = 0 WHERE id = 'v1'").run();
    db.raw.prepare("DELETE FROM search_videos WHERE id IN ('v2', 'v3')").run(); // v2 visible, v3 not
    const stats = await getIndexStats(new MemoryR2() as never, db as never);
    assert.equal(stats.totalVideos, 19); // 20 visible + v0 - v1 - v2
    assert.equal(stats.totalVideosCounted, true, 'a database empty at migration time counts from the start');
    assert.equal(db.sqls.length, 1);
    assert.match(db.sqls[0], /FROM index_counters WHERE name = \?/);
    assert.doesNotMatch(db.sqls[0], /search_videos|COUNT\(/i);
  });

  it('says the count is not complete while videos stored before the counter are uncounted', async () => {
    const db = sqlite();
    addVideo(db.raw, 'old', 1);
    // As migration 0154 leaves an existing database: nothing counted yet
    db.raw.prepare("UPDATE index_counters SET value = 0, upto = 0 WHERE name = 'search_videos:visible'").run();
    addVideo(db.raw, 'new', 1); // rowid above upto: left for the backfill job
    const stats = await getIndexStats(new MemoryR2() as never, db as never);
    assert.equal(stats.totalVideos, 0);
    assert.equal(stats.totalVideosCounted, false);
  });

  it('tolerates missing, malformed and odd index objects', async () => {
    const bucket = new MemoryR2();
    await bucket.put('index:recent-videos', JSON.stringify({ id: 'index:recent-videos', lastUpdated: new Date().toISOString(), videos: [{ id: 'a' }, { id: 'b' }] }));
    await bucket.put('index:trending-videos', JSON.stringify({ id: 'index:trending-videos', lastUpdated: 'not a date', videos: { not: 'an array' } }));
    await bucket.put('index:popular-videos:all', '{ broken json');
    await bucket.put('index:popular-videos:daily', JSON.stringify(null));
    const stats = await getIndexStats(bucket as never, undefined);
    assert.deepEqual(stats.indices.map((i) => [i.name, i.count, i.stale]), [
      ['recent', 2, false],
      ['trending', 0, true],
    ]);
    assert.equal(stats.totalVideos, 0);
    assert.equal(stats.totalVideosCounted, false);
  });
});
