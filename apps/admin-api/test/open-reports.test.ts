/**
 * `open_report_videos` (docs/features/ads.md §adsAllowed on a video): the videos site's copy of which videos have a report that
 * waits for a decision, over the real migrations of both databases.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { lastOpenReportsRun, noteOpenReport, syncOpenReports } from '@al-ummah/shared-types';
import { guestReportSubmit } from '../src/endpoints/moderation/GuestReportSubmit';
import worker from '../src/index';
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
    await noteOpenReport(t.reports, t.search, id);
  }
  assert.deepEqual(await t.copy(), ['v_new', 'v_review']);
  // One of two is decided: the video still waits
  await t.file('r2', 'v_new');
  await t.decide('r_v_new');
  assert.equal(await noteOpenReport(t.reports, t.search, 'v_new'), true);
  await t.decide('r2');
  assert.equal(await noteOpenReport(t.reports, t.search, 'v_new'), false);
  assert.deepEqual(await t.copy(), ['v_review']);
});

/** Runs `between` once, just before the first statement that matches is sent */
function before(db: any, match: RegExp, between: () => Promise<unknown>) {
  let done = false;
  const wrap = (sql: string, statement: any): any => {
    const call = (name: string) => async () => {
      if (!done && match.test(sql)) {
        done = true;
        await between();
      }
      return statement[name]();
    };
    return { bind: (...args: unknown[]) => wrap(sql, statement.bind(...args)), first: call('first'), all: call('all'), run: call('run') };
  };
  return { prepare: (sql: string) => wrap(sql, db.prepare(sql)) };
}

it('a report filed while another look removes its video is not lost, with any clock', async () => {
  const filed = async (t: ReturnType<typeof setup>) => {
    await t.file('r_new', 'v1');
    await noteOpenReport(t.reports, t.search, 'v1');
  };
  const one = setup();
  assert.equal(await noteOpenReport(one.reports, before(one.search, /^DELETE/, () => filed(one)) as never, 'v1'), true);
  assert.deepEqual(await one.copy(), ['v1']);
  const run = setup();
  await run.search.prepare("INSERT INTO open_report_videos (video_id) VALUES ('v1'), ('v_old')").run();
  await syncOpenReports(run.reports, before(run.search, /^DELETE/, () => filed(run)) as never, 1);
  assert.deepEqual(await run.copy(), ['v1']);
});

it('a report filed between the two reads of the run is never taken out, not for a moment', async () => {
  const t = setup();
  const filed = async () => {
    await t.file('r_new', 'v1');
    await noteOpenReport(t.reports, t.search, 'v1');
  };
  // Before the second read, whichever of the two it is
  let reads = 0;
  const second = (db: any) => before(db, /^SELECT/, async () => { if (++reads === 2) await filed(); });
  assert.deepEqual(await syncOpenReports(second(t.reports) as never, second(t.search) as never, 1), { added: 1, removed: 0 });
  assert.equal(reads, 2);
  assert.deepEqual(await t.copy(), ['v1']);
});

it('the 5-minute run adds and removes what was missed, and reads only open reports, not every one ever filed', async () => {
  const t = setup();
  await t.file('a', 'v1');
  await t.file('b', 'v1', 'reviewing');
  await t.file('c', 'v2');
  await t.search.prepare("INSERT INTO open_report_videos (video_id) VALUES ('v_old')").run();
  const asked: string[] = [];
  const traced = { prepare: (sql: string) => (asked.push(sql), t.reports.prepare(sql)) };
  assert.deepEqual(await syncOpenReports(traced as never, t.search, 5), { added: 2, removed: 1 });
  assert.deepEqual(await t.copy(), ['v1', 'v2']);
  assert.deepEqual(await syncOpenReports(t.reports, t.search, 6), { added: 0, removed: 0 });
  for (const sql of asked) {
    const plan = (await t.reports.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()).results as Array<{ detail: string }>;
    assert.match(plan.map((r) => r.detail).join(' | '), /SEARCH reports USING (COVERING )?INDEX idx_reports_open_entity \(status=\? AND entity_type=\?\)/);
  }
});

it('writes down when a run was complete, and not for one that failed', async () => {
  const t = setup();
  assert.equal(await lastOpenReportsRun(t.search), null);
  await syncOpenReports(t.reports, t.search, 5);
  await syncOpenReports(t.reports, t.search, 10);
  assert.equal(await lastOpenReportsRun(t.search), 10);
  await assert.rejects(syncOpenReports({ prepare: () => { throw new Error('down'); } } as never, t.search, 15));
  assert.equal(await lastOpenReportsRun(t.search), 10);
});

/** admin-api's own 5-minute schedule, off the hour */
async function cron(env: Record<string, unknown>) {
  const pending: Promise<unknown>[] = [];
  const said: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => void said.push(JSON.stringify(args));
  try {
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: Date.parse('2026-12-01T10:30:00Z') } as never, env as never, { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as never);
    await Promise.allSettled(pending);
  } finally {
    console.error = real;
  }
  return said.join('\n');
}

it('the 5-minute schedule starts the run, and says so when it has no search database', async () => {
  const t = setup();
  await t.file('a', 'v1');
  const from = Date.now();
  await cron({ REPORTS_DB: t.reports, SEARCH_DB: t.search });
  assert.deepEqual(await t.copy(), ['v1']);
  assert.ok((await lastOpenReportsRun(t.search))! >= from);
  assert.match(await cron({ REPORTS_DB: t.reports }), /SEARCH_DB is not bound: videos with an open report/);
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
