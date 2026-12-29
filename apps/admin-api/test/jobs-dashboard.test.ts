/** The jobs projection and its read API over the real schema: order, repeats, totals, scopes, retention, erasure, plans. */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { forgetFeatureSwitches, JOB_PIPELINES, type JobEvent, type JobSnapshot, type JobState } from '@al-ummah/shared-types';
import { applyJobOps } from '../src/lib/jobs-dashboard/store';
import { drainOutbox, scheduleJobReads, sweepJobs } from '../src/lib/jobs-dashboard/project';
import { consumeJobs, retryProjection } from '../src/lib/jobs-dashboard/queue';
import { LIST_SQL, listStreams, parseJobsQuery, zoneMidnight } from '../src/lib/jobs-dashboard/read';
import { applyFeatureGates } from '../src/middleware/require-feature';
import { change, jobsHarness, put, type Harness } from './jobs-dashboard-env';

const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;
let h: Harness;
let n = 0;
beforeEach(async () => {
  h = await jobsHarness();
});

const snap = (id: string, state: JobState, at: number, more: Partial<JobSnapshot> = {}): JobEvent => ({
  eid: `e${++n}`,
  at,
  seq: 0,
  job: { id, src: 'caption', pipeline: 'captions', kind: 'transcribe', state, attempt: state === 'queued' ? 0 : 1, createdAt: NOW - 10 * MIN, updatedAt: at, ...more },
});
const apply = (...events: JobEvent[]) => applyJobOps(h.env.REPORTS_DB, events.map((event) => ({ op: 'event', event })));
const gauges = async () => Object.fromEntries((await h.env.REPORTS_DB.prepare('SELECT pipeline, state, SUM(n) AS n FROM job_gauge WHERE n <> 0 GROUP BY 1, 2').all<{ pipeline: string; state: string; n: number }>()).results.map((g) => [`${g.pipeline}.${g.state}`, g.n]));

/** The gauges are kept by triggers; counting the rows must always say the same. */
async function gaugesHold() {
  const counted = Object.fromEntries((await h.env.REPORTS_DB.prepare('SELECT pipeline, state, COUNT(*) AS n FROM job_head GROUP BY 1, 2').all<{ pipeline: string; state: string; n: number }>()).results.map((g) => [`${g.pipeline}.${g.state}`, g.n]));
  assert.deepEqual(await gauges(), counted);
}

test('the same change twice, and an old one late, change nothing', async () => {
  const queued = snap('caption:a', 'queued', NOW - 5 * MIN);
  const running = snap('caption:a', 'running', NOW - 4 * MIN);
  const done = snap('caption:a', 'succeeded', NOW - MIN, { costMicros: 1000 });
  await apply(queued, running, done);
  const before = await h.head('caption:a');
  assert.deepEqual(await apply(done), []);
  await apply(running);
  await apply(snap('caption:a', 'running', NOW - 3 * MIN));
  const after = await h.head('caption:a');
  assert.equal(after!.state, 'succeeded');
  assert.equal(after!.spend, before!.spend);
  assert.equal(after!.counted_gen, 1);
  await gaugesHold();
  const { results } = await h.env.REPORTS_DB.prepare('SELECT SUM(done) AS done, SUM(failed) AS failed FROM job_hour').all<{ done: number; failed: number }>();
  assert.deepEqual({ ...results[0] }, { done: 1, failed: 0 });
});

test('a crash between applying and deleting reads the same outbox rows again without counting twice', async () => {
  await put(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1', video_id: 'v1', kind: 'transcribe', status: 'queued', created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString() });
  await change(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1' }, { status: 'failed', error: 'timeout' });
  const { results } = await h.env.SEARCH_DB.prepare('SELECT * FROM job_outbox').all<Record<string, unknown>>();
  await drainOutbox(h.env, 'search');
  const first = await h.head('caption:c1');
  for (const row of results) await put(h.env.SEARCH_DB, 'job_outbox', row);
  await drainOutbox(h.env, 'search');
  assert.deepEqual(await h.head('caption:c1'), first);
  await gaugesHold();
});

test('a retry is a new run: its attempts follow on, and both ends count', async () => {
  await apply(snap('caption:a', 'queued', NOW - 9 * MIN, { run: '1' }), snap('caption:a', 'running', NOW - 8 * MIN, { run: '1' }), snap('caption:a', 'failed', NOW - 7 * MIN, { run: '1', reason: 'timeout' }), snap('caption:a', 'queued', NOW - 6 * MIN, { run: '2' }), snap('caption:a', 'running', NOW - 5 * MIN, { run: '2' }), snap('caption:a', 'succeeded', NOW - 4 * MIN, { run: '2' }));
  const head = (await h.head('caption:a'))!;
  assert.equal(head.generation, 2);
  assert.equal(head.state, 'succeeded');
  const { body } = await h.get('/summary?zone=UTC');
  assert.equal(body.result.totals.succeeded, 1);
  assert.equal(body.result.totals.failed, 1);
  assert.equal(body.result.totals.failureRate, 0.5);
  const detail = (await h.get('/caption%3Aa')).body.result;
  assert.equal(detail.previousAttempts, 1);
  assert.deepEqual(detail.current.lines.map((l: { code: string }) => l.code), ['queued', 'started', 'succeeded']);
  const older = (await h.get('/caption%3Aa/attempts')).body.result;
  assert.deepEqual(older.attempts.map((a: { state: string; reason: string }) => [a.state, a.reason]), [['failed', 'timeout']]);
  const log = (await h.get(`/caption%3Aa/attempts/${older.attempts[0].seq}/events`)).body.result;
  assert.equal(log.lines.at(-1).code, 'failed');
});

test('the summary covers all 16 pipelines; waiting work is not queued and work due later is not a wait', async () => {
  await apply(
    snap('caption:q', 'queued', NOW - 30 * MIN, { createdAt: NOW - 30 * MIN }),
    snap('caption:w', 'waiting', NOW - 90 * MIN, { reason: 'budget' }),
    snap('caption:f', 'failed', NOW - MIN, { reason: 'timeout' }),
    snap('caption:r', 'retrying', NOW - MIN, { nextRunAt: NOW + 60 * MIN }),
    snap('dead_letter:1', 'dlq', NOW - MIN, { src: 'dead_letter', pipeline: 'events', kind: 'dead-letter' }),
  );
  const { body } = await h.get('/summary?zone=America/New_York');
  const s = body.result;
  assert.deepEqual(s.pipelines.map((p: { pipeline: string }) => p.pipeline), [...JOB_PIPELINES]);
  const captions = s.pipelines.find((p: { pipeline: string }) => p.pipeline === 'captions');
  assert.equal(captions.queued, 2);
  assert.equal(captions.waiting, 1);
  assert.equal(captions.failed, 1);
  assert.ok(Math.abs(captions.oldestQueuedAt - (NOW - 30 * MIN)) < 1000);
  assert.equal(s.pipelines.find((p: { pipeline: string }) => p.pipeline === 'events').dlq, 1);
  assert.equal(s.totals.oldest.pipeline, 'captions');
  assert.equal(s.hours.length, 24);
  assert.equal((await h.get('/summary?zone=Mars/One')).status, 400);
});

test('spend counts only what a job cost since midnight where the reader is', async () => {
  const midnight = zoneMidnight(NOW, 'Asia/Riyadh');
  await apply(snap('caption:y', 'succeeded', midnight - MIN, { costMicros: 900_000, createdAt: midnight - 5 * MIN }), snap('caption:t', 'succeeded', midnight + 1, { costMicros: 250_000, createdAt: midnight }));
  const { body } = await h.get('/summary?zone=Asia/Riyadh');
  assert.equal(body.result.totals.spendMicros, 250_000);
});

test('midnight in a zone is right on the days the clock changes', () => {
  // 1 November 2026: New York goes back an hour at 02:00, so the day began at 04:00 UTC and noon is 17:00 UTC
  assert.equal(zoneMidnight(Date.parse('2026-11-01T17:00:00Z'), 'America/New_York'), Date.parse('2026-11-01T04:00:00Z'));
  assert.equal(zoneMidnight(Date.parse('2026-03-08T16:00:00Z'), 'America/New_York'), Date.parse('2026-03-08T05:00:00Z'));
  assert.equal(zoneMidnight(Date.parse('2026-12-13T20:59:59Z'), 'Asia/Riyadh'), Date.parse('2026-12-12T21:00:00Z'));
});

test('child safety jobs exist for super admins only, in totals too', async () => {
  const iso = new Date(NOW).toISOString();
  await put(h.env.SEARCH_DB, 'admin_jobs', { id: 'cs', kind: 'csam.contain', target_kind: 'video', target_id: 'v-secret', status: 'failed', created_at: iso, updated_at: iso, finished_at: iso });
  await h.drain();
  const admin = { summary: (await h.get('/summary')).body.result, list: (await h.get('/')).body.result, one: await h.get('/admin%3Acs'), file: await h.get('/admin%3Acs/export') };
  assert.equal(admin.summary.totals.failed, 0);
  assert.equal(admin.summary.pipelines.reduce((sum: number, p: { failed: number }) => sum + p.failed, 0), 0);
  assert.deepEqual([admin.list.jobs.length, admin.list.total], [0, 0]);
  assert.deepEqual([admin.one.status, admin.file.status], [404, 404]);
  assert.equal((await h.get('/', 'super_admin')).body.result.total, 1);
  assert.equal((await h.get('/admin%3Acs', 'super_admin')).status, 200);
});

test('the lost transcripts job brings its two counts, and no other result leaves', async () => {
  const at = new Date(NOW).toISOString();
  const add = (id: string, kind: string, status: string, result: unknown) => put(h.env.SEARCH_DB, 'admin_jobs', { id, kind, target_kind: 'video', target_id: 'caption-transcripts', status, result: result === null ? null : JSON.stringify(result), created_at: at, updated_at: at });
  await add('done', 'captions.recover-transcripts', 'succeeded', { recovered: 12, gone: 3, failed: 2, note: 'private' });
  await add('zero', 'captions.recover-transcripts', 'succeeded', { recovered: 0, gone: 0 });
  await add('started', 'captions.recover-transcripts', 'running', null);
  await add('old', 'captions.recover-transcripts', 'succeeded', { done: true });
  await add('other', 'images.index-owners', 'succeeded', { recovered: 5, gone: 5, indexed: 9 });
  await h.drain();
  const list = async () => (await h.get('/')).body.result.jobs as { id: string; transcripts?: unknown }[];
  const counts = Object.fromEntries((await list()).map((j) => [j.id, j.transcripts]));
  assert.deepEqual(counts, { 'admin:done': { recovered: 12, gone: 3 }, 'admin:zero': { recovered: 0, gone: 0 }, 'admin:started': null, 'admin:old': null, 'admin:other': undefined });
  assert.doesNotMatch(JSON.stringify(await list()), /private|indexed|"failed"/);
  // A result nobody can read costs the numbers, never the list
  await change(h.env.SEARCH_DB, 'admin_jobs', { id: 'done' }, { result: '{broken' });
  const broken = await list();
  assert.equal(broken.length, 5);
  assert.ok(broken.every((j) => !('transcripts' in j)));
});

test('without ops:read nothing is readable', async () => {
  for (const path of ['/summary', '/', '/caption%3Aa', '/caption%3Aa/export']) assert.equal((await h.get(path, 'moderator')).status, 403);
});

test('pages follow on without gaps or repeats, whatever the filter', async () => {
  const events: JobEvent[] = [];
  for (let i = 0; i < 25; i++) events.push(snap(`caption:${String(i).padStart(2, '0')}`, i % 5 === 0 ? 'failed' : 'succeeded', NOW - Math.floor(i / 2) * MIN, { channelId: i % 2 ? 'ch1' : 'ch2', item: { kind: 'video', id: `v${i % 3}` } }));
  await apply(...events);
  for (const [filter, expected] of [['', 25], ['pipeline=captions', 25], ['state=failed', 5], ['pipeline=captions&state=succeeded', 20], ['channelId=ch1', 12], ['targetKind=video&targetId=v0', 9], ['channelId=ch2&state=failed', 3]] as const) {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const { body, status } = await h.get(`/?limit=4&${filter}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      assert.equal(status, 200, filter);
      seen.push(...body.result.jobs.map((j: { id: string }) => j.id));
      cursor = body.result.nextCursor;
    } while (cursor);
    assert.equal(seen.length, expected, filter);
    assert.equal(new Set(seen).size, expected, filter);
  }
  const page = (await h.get('/?limit=4&state=failed')).body.result;
  assert.equal(page.total, 5);
  assert.equal((await h.get(`/?limit=4&cursor=${page.nextCursor}`)).status, 400);
});

test('filters are checked: unknown names, half a target and ranges over 31 days are refused', async () => {
  for (const q of ['pipeline=x', 'state=x', 'targetKind=video', 'limit=0', 'limit=101', 'cursor=zzz', `from=${NOW - 40 * DAY}`, 'to=2026-01-01T00:00:00Z']) assert.equal((await h.get(`/?${q}`)).status, 400, q);
  assert.equal(parseJobsQuery({ kind: 'video.purge' }).pipeline, 'admin');
});

test('every list is one seek on an index, with nothing sorted or scanned', async () => {
  const present = [{ pipeline: 'captions', state: 'failed' }];
  for (const q of [{}, { pipeline: 'captions' }, { state: 'failed' }, { pipeline: 'captions', state: 'failed' }, { channelId: 'c' }, { targetKind: 'video', targetId: 'v' }, { pipeline: 'captions', from: String(NOW - DAY) }]) {
    for (const stream of listStreams(parseJobsQuery(q as Record<string, string>), ['admin'], present)) {
      const { results } = await h.env.REPORTS_DB.prepare(`EXPLAIN QUERY PLAN ${LIST_SQL(stream.where, true)}`).bind(...stream.args, NOW, 'x', 50).all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join('; ');
      assert.match(plan, /SEARCH job_head USING INDEX/, JSON.stringify(q));
      assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/, `${JSON.stringify(q)}: ${plan}`);
    }
  }
});

test('names are read when shown, from the index as it is now', async () => {
  await put(h.env.SEARCH_DB, 'content_ownership', { kind: 'video', id: 'v1', channel_id: 'ch1' });
  await apply(snap('caption:a', 'running', NOW, { item: { kind: 'video', id: 'v1' }, channelId: 'ch1' }));
  const [job] = (await h.get('/')).body.result.jobs;
  assert.deepEqual([job.item.id, job.channel.id], ['v1', 'ch1']);
  assert.ok('title' in job.item && 'name' in job.channel);
});

test('an export holds every attempt, says what is missing and is audited', async () => {
  await apply(snap('caption:a', 'running', NOW - 5 * MIN, { run: '1' }), snap('caption:a', 'failed', NOW - 4 * MIN, { run: '1', reason: 'timeout' }), snap('caption:a', 'queued', NOW - 3 * MIN, { run: '2' }));
  const { body } = await h.get('/caption%3Aa/export');
  assert.equal(body.result.attempts.length, 2);
  assert.deepEqual(body.result.gaps, ['before_first_record']);
  assert.equal(body.result.attempts[0].gap, true);
  const row = await h.env.REPORTS_DB.prepare("SELECT key, new_value, actor_id FROM site_settings_log WHERE key = 'content:job:caption:a'").first<{ new_value: string; actor_id: string }>();
  assert.match(row!.new_value, /"export"/);
  assert.equal(row!.actor_id, 'u-admin');
});

test('an export carries ids, never a title or a channel name: a downloaded file cannot be erased', async () => {
  await put(h.env.SEARCH_DB, 'content_ownership', { kind: 'video', id: 'v1', channel_id: 'ch1', admin_title: 'The night sky' });
  await apply(snap('caption:a', 'failed', NOW, { channelId: 'ch1', item: { kind: 'video', id: 'v1' } }));
  assert.equal((await h.get('/caption%3Aa')).body.result.item.title, 'The night sky');
  const { job } = (await h.get('/caption%3Aa/export')).body.result;
  assert.deepEqual([job.item, job.channel], [{ kind: 'video', id: 'v1' }, { id: 'ch1' }]);
});

test('30 days after a job finished it is gone with its log; open work stays however old', async () => {
  await apply(
    snap('caption:old', 'succeeded', NOW - 31 * DAY, { createdAt: NOW - 31 * DAY, finishedAt: NOW - 31 * DAY }),
    snap('caption:new', 'failed', NOW - 29 * DAY, { createdAt: NOW - 29 * DAY, finishedAt: NOW - 29 * DAY }),
    snap('caption:stuck', 'queued', NOW - 60 * DAY, { createdAt: NOW - 60 * DAY }),
  );
  assert.equal((await sweepJobs(h.env.REPORTS_DB, NOW)).jobs, 1);
  assert.deepEqual((await h.heads()).map((j) => j.id), ['caption:new', 'caption:stuck']);
  for (const table of ['job_event', 'job_attempt']) assert.equal((await h.env.REPORTS_DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE job_id = 'caption:old'`).first<{ n: number }>())!.n, 0);
  assert.equal((await h.env.REPORTS_DB.prepare('SELECT COUNT(*) AS n FROM job_hour WHERE hour < ?').bind(Math.floor((NOW - 30 * DAY) / 3_600_000)).first<{ n: number }>())!.n, 0);
  await gaugesHold();
});

test('the daily tick queues the sweep, and the sweep goes on until it is done', async () => {
  const events = Array.from({ length: 200 }, (_, i) => snap(`caption:${i}`, 'succeeded', NOW - 40 * DAY, { createdAt: NOW - 40 * DAY, finishedAt: NOW - 40 * DAY }));
  await apply(...events);
  await scheduleJobReads(h.env, true);
  assert.deepEqual(h.sent.map((m) => m.type), ['poke', 'poke', 'poke', 'poke', 'sweep']);
  await h.deliver();
  assert.equal((await h.heads()).length, 0);
});

test('erasing a video or a channel takes the logs of its jobs at once', async () => {
  await apply(snap('caption:a', 'failed', NOW - DAY, { item: { kind: 'video', id: 'v1' }, channelId: 'ch1' }), snap('caption:b', 'failed', NOW - DAY, { item: { kind: 'video', id: 'v2' }, channelId: 'ch1' }), snap('caption:c', 'failed', NOW - DAY, { item: { kind: 'video', id: 'v3' }, channelId: 'ch2' }));
  const purge = (id: string, kind: string, target: string) => apply(snap(`admin:${id}`, 'succeeded', NOW, { src: 'admin', pipeline: 'admin', kind, item: { kind: kind.split('.')[0]!, id: target } }));
  await purge('p1', 'video.purge', 'v1');
  assert.equal(await h.head('caption:a'), null);
  assert.ok(await h.head('caption:b'));
  await purge('p2', 'channel.purge', 'ch1');
  assert.deepEqual((await h.heads()).map((j) => j.id), ['admin:p1', 'admin:p2', 'caption:c']);
  await gaugesHold();
});

test('a source row that is deleted takes its job along', async () => {
  const iso = new Date(NOW).toISOString();
  await put(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1', video_id: 'v1', kind: 'transcribe', status: 'failed', created_at: iso, updated_at: iso });
  await h.drain();
  assert.ok(await h.head('caption:c1'));
  await h.env.SEARCH_DB.prepare("DELETE FROM caption_jobs WHERE id = 'c1'").run();
  await h.drain();
  assert.equal(await h.head('caption:c1'), null);
  await gaugesHold();
});

test('a delivery that gives up is kept, flagged on the Errors page, and Retry there reads it again', async () => {
  const event = snap('caption:a', 'running', NOW);
  await consumeJobs({ queue: 'al-ummah-now-jobs-dlq', messages: [{ id: 'm1', body: { v: 1, type: 'event', event }, attempts: 1, ack() {}, retry() { assert.fail('kept'); } }, { id: 'm2', body: { v: 1, type: 'poke', db: 'search' }, attempts: 1, ack() {}, retry() { assert.fail('kept'); } }] }, h.env);
  const item = await h.env.REPORTS_DB.prepare("SELECT status FROM error_actions WHERE item_key = 'jobs-projection'").first<{ status: string }>();
  assert.equal(item?.status, 'open');
  assert.equal((await h.get('/summary')).body.result.sources.find((s: { name: string }) => s.name === 'search').behind, true);
  assert.deepEqual(await retryProjection(h.env), { ok: true, requeued: 2 });
  await h.deliver();
  assert.equal((await h.head('caption:a'))?.state, 'running');
  assert.equal((await h.get('/summary')).body.result.sources.find((s: { name: string }) => s.name === 'search').behind, false);
  assert.equal((await h.env.REPORTS_DB.prepare("SELECT status FROM error_actions WHERE item_key = 'jobs-projection'").first<{ status: string }>())?.status, 'resolved');
});

test('a failing database sends the message round again and applies nothing', async () => {
  const broken = { ...h.env, REPORTS_DB: { prepare: () => { throw new Error('D1_ERROR'); }, batch: () => { throw new Error('D1_ERROR'); } } } as never;
  let retried = 0;
  await consumeJobs({ queue: 'al-ummah-now-jobs', messages: [{ id: 'm', body: { v: 1, type: 'event', event: snap('caption:a', 'running', NOW) }, attempts: 2, ack() { assert.fail('not done'); }, retry() { retried++; } }] }, broken);
  assert.equal(retried, 1);
});

test('a problem links to its item on the Errors page while that is open', async () => {
  await apply(snap('caption:c9', 'failed', NOW, { reason: 'timeout', item: { kind: 'video', id: 'v1' } }));
  assert.equal((await h.get('/caption%3Ac9')).body.result.links.errors, null);
  await put(h.env.REPORTS_DB, 'error_actions', { id: 'ea1', group_id: 'eg_1', environment: 'test', item_key: 'caption-job:c9', status: 'open' });
  const { links } = (await h.get('/caption%3Ac9')).body.result;
  assert.deepEqual(links, { item: '/videos/v1', errors: '/errors/eg_1', source: '/operations/caption-jobs' });
});

test('the API answers feature_off until the Live jobs dashboard switch is on; the projection runs either way', async () => {
  forgetFeatureSwitches();
  const app = new Hono();
  applyFeatureGates(app, 'admin-api');
  app.all('*', (c) => c.text('handler'));
  const status = async (path: string) => (await app.request(`/api/ops/jobs${path}`, {}, h.env as never)).status;
  const paths = ['', '/summary', '/caption:a', '/caption:a/attempts', '/caption:a/attempts/1/events', '/caption:a/export'];
  for (const p of paths) assert.equal(await status(p), 404, p);
  await apply(snap('caption:a', 'running', NOW));
  assert.equal((await h.head('caption:a'))?.state, 'running');
  await h.env.SEARCH_DB.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES ('jobsDashboard', 1, 1, 'test', '2026-12-13T00:00:00Z')").run();
  forgetFeatureSwitches();
  for (const p of paths) assert.equal(await status(p), 200, p);
  forgetFeatureSwitches();
});
