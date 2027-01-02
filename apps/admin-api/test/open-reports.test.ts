/**
 * `open_report_videos` (docs/features/ads.md §adsAllowed on a video): the videos site's copy of which videos have a report that
 * waits for a decision, over the real migrations of both databases.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { noteOpenReport, syncOpenReports } from '@al-ummah/shared-types';
import { guestReportSubmit } from '../src/endpoints/moderation/GuestReportSubmit';
import { noteVideoReport } from '../src/lib/moderation/openReports';
import { sqliteD1 } from './d1-sqlite';
import { searchD1 } from './ads-support';

function setup() {
  const reports = sqliteD1() as any;
  const search = searchD1() as any;
  const file = (id: string, video: string, status = 'pending', type = 'video') =>
    reports.prepare(`INSERT INTO reports (id, entity_type, entity_id, reporter_id, reason, status, created_at) VALUES (?, ?, ?, 'usr_r', 'spam', ?, '2026-11-01T10:00:00Z')`).bind(id, type, video, status).run();
  const decide = (id: string) => reports.prepare("UPDATE reports SET status = 'dismissed' WHERE id = ?").bind(id).run();
  const copy = async () => ((await search.prepare('SELECT video_id FROM open_report_videos ORDER BY video_id').all()).results as Array<{ video_id: string }>).map((r) => r.video_id);
  return { reports, search, file, decide, copy };
}

it('new and being reviewed count; decided ones and reports about other things do not', async () => {
  const t = setup();
  for (const [id, status, type] of [['v_new', 'pending'], ['v_review', 'reviewing'], ['v_done', 'resolved'], ['v_no', 'dismissed'], ['v_comment', 'pending', 'comment']] as const) {
    await t.file(`r_${id}`, id, status, type);
    await noteOpenReport(t.reports, t.search, id, 1);
  }
  assert.deepEqual(await t.copy(), ['v_new', 'v_review']);
  // One of two is decided: the video still waits
  await t.file('r2', 'v_new');
  await t.decide('r_v_new');
  assert.equal(await noteOpenReport(t.reports, t.search, 'v_new', 2), true);
  await t.decide('r2');
  assert.equal(await noteOpenReport(t.reports, t.search, 'v_new', 3), false);
  assert.deepEqual(await t.copy(), ['v_review']);
});

it('a look that began earlier does not remove what a later one found', async () => {
  const t = setup();
  await t.search.prepare('INSERT INTO open_report_videos (video_id, seen_at) VALUES (?, 20)').bind('v1').run();
  await noteOpenReport(t.reports, t.search, 'v1', 10);
  await syncOpenReports(t.reports, t.search, 10);
  assert.deepEqual(await t.copy(), ['v1']);
  await syncOpenReports(t.reports, t.search, 30);
  assert.deepEqual(await t.copy(), []);
});

it('the 5-minute run adds and removes what was missed, writes nothing when both agree, and reads through an index', async () => {
  const t = setup();
  await t.file('a', 'v1');
  await t.file('b', 'v1', 'reviewing');
  await t.file('c', 'v2');
  await t.search.prepare('INSERT INTO open_report_videos (video_id, seen_at) VALUES (?, 1)').bind('v_old').run();
  assert.deepEqual(await syncOpenReports(t.reports, t.search, 5), { added: 2, removed: 1 });
  assert.deepEqual(await t.copy(), ['v1', 'v2']);
  assert.deepEqual(await syncOpenReports(t.reports, t.search, 6), { added: 0, removed: 0 });
  const plan = (await t.reports.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT entity_id AS id FROM reports WHERE status IN ('pending', 'reviewing') AND entity_type = 'video'").all()).results as Array<{ detail: string }>;
  assert.match(plan.map((r) => r.detail).join(' | '), /SEARCH reports USING (COVERING )?INDEX idx_reports/);
});

it('a report without an account reaches the copy at once, and a database that is down does not lose the report', async () => {
  const t = setup();
  const app = new Hono();
  app.post('/r', (c) => guestReportSubmit(c as never));
  const env = { INTERNAL_API_KEY: 'k', REPORTS_DB: t.reports, SEARCH_DB: t.search, ENVIRONMENT: 'production' };
  const send = (entityId: string) => app.request('/r', { method: 'POST', body: JSON.stringify({ entityType: 'video', entityId, reason: 'spam', details: 'Advertising', website: '' }), headers: { 'Content-Type': 'application/json', 'X-Client-IP': '198.51.100.7', 'X-API-Key': 'k' } }, env);
  assert.equal((await send('vid_1')).status, 201);
  assert.deepEqual(await t.copy(), ['vid_1']);
  await t.search.prepare('ALTER TABLE open_report_videos RENAME TO gone').run();
  assert.equal((await send('vid_2')).status, 201);
  await noteVideoReport(env as never, 'video', 'vid_2');
  await noteVideoReport({ REPORTS_DB: t.reports } as never, 'video', 'vid_2');
});
