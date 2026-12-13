/** Retry, Cancel and "Retry all failed" on the jobs dashboard: who may, once, through the queue, audited, flagged when it gives up. */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetFeatureSwitches, JOB_PIPELINES, JOB_SOURCES, type JobSnapshot, type JobState } from '@al-ummah/shared-types';
import { CANCEL_SOURCES, COMMAND_RUNS, COMMANDS_PER_MINUTE, staleCommands } from '../src/lib/jobs-dashboard/actions';
import { commandFlag, retryCommand } from '../src/lib/jobs-dashboard/queue';
import { scheduleJobReads } from '../src/lib/jobs-dashboard/project';
import { applyJobOps } from '../src/lib/jobs-dashboard/store';
import { BUILTIN_RETRIES } from '../src/lib/errors-actions';
import { change, jobsHarness, put, type Harness } from './jobs-dashboard-env';

const NOW = Date.now();
let h: Harness;
let calls: { path: string; body: any; actor: string | null }[];
let answer: (path: string) => Response;
let n = 0;

beforeEach(async () => {
  forgetFeatureSwitches();
  calls = [];
  answer = () => Response.json({ success: true, result: {} });
  const service = {
    fetch: async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : null, actor: new Headers(init.headers).get('X-Admin-Actor') });
      return answer(path);
    },
  };
  h = await jobsHarness({ VIDEOS: service, PROCESSOR: service, SCHEDULER: service, INTERNAL_API_KEY: 'k' } as never);
  await turnOn();
  assert.equal((await h.post('/actions', { pipelines: [...JOB_PIPELINES] }, { method: 'PUT', role: 'super_admin' })).status, 200);
});

async function turnOn(on = true): Promise<void> {
  for (const key of ['jobsDashboard', 'jobsDashboardActions']) {
    await h.env.SEARCH_DB.prepare("INSERT INTO feature_switches (key, enabled, version, updated_by, updated_at) VALUES (?1, ?2, 1, 'test', '2026-12-13T00:00:00Z') ON CONFLICT (key) DO UPDATE SET enabled = ?2").bind(key, on ? 1 : 0).run();
  }
  forgetFeatureSwitches();
}
/** A job as a worker would send it */
const job = (id: string, state: JobState, more: Partial<JobSnapshot> = {}) =>
  applyJobOps(h.env.REPORTS_DB, [{ op: 'event', event: { eid: `e${++n}`, at: NOW + n, seq: 0, job: { id, src: id.split(':')[0]!, pipeline: 'captions', kind: 'transcribe', state, attempt: 1, createdAt: NOW, updatedAt: NOW, ref: { jobId: id.split(':')[1]! }, ...more } } }]);
const iso = (ms = NOW) => new Date(ms).toISOString();
/** A caption job in its own table, read through its triggers */
async function captionJob(id: string, status: string): Promise<void> {
  await put(h.env.SEARCH_DB, 'caption_jobs', { id, video_id: `v-${id}`, channel_id: 'ch1', kind: 'transcribe', status, created_at: iso(), updated_at: iso(), attempts: 3 });
  await h.drain();
}
async function act(id: string, action: 'retry' | 'cancel', options: { role?: string; key?: string; body?: object } = {}) {
  const head = await h.head(id);
  return h.post(`/${encodeURIComponent(id)}/${action}`, options.body ?? { generation: head?.generation ?? 1, revision: head?.revision ?? 1 }, { role: options.role ?? 'admin', key: options.key ?? `key-${++n}-abcdef` });
}
const command = (id: string) => h.env.REPORTS_DB.prepare('SELECT * FROM job_command WHERE id = ?').bind(id).first<any>();
const audits = async () => (await h.env.REPORTS_DB.prepare("SELECT key, new_value, actor_id FROM site_settings_log WHERE key LIKE 'content:job:%' ORDER BY created_at").all<any>()).results;
const flag = async (key: string) => (await h.env.REPORTS_DB.prepare('SELECT status FROM error_actions WHERE item_key = ?').bind(key).first<{ status: string }>())?.status ?? null;

test('every source with a Cancel knows how to cancel, and no other does', () => {
  assert.deepEqual([...CANCEL_SOURCES].sort(), Object.entries(JOB_SOURCES).filter(([, s]) => 'cancel' in s).map(([k]) => k).sort());
});

test('Retry is recorded, audited and run from the queue through the source’s own retry', async () => {
  await captionJob('c1', 'failed');
  const before = (await h.get('/caption%3Ac1')).body.result;
  assert.deepEqual(before.actions, { retry: { allowed: true, why: null }, cancel: { allowed: false, why: 'state' } });
  answer = () => {
    void change(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1' }, { status: 'queued', attempts: 0, updated_at: iso(NOW + 5000) });
    return Response.json({ success: true, result: {} });
  };
  const res = await act('caption:c1', 'retry');
  assert.equal(res.status, 202);
  assert.equal(res.body.result.state, 'queued');
  assert.equal(calls.length, 0, 'the request does none of the work');
  assert.equal((await h.get('/caption%3Ac1')).body.result.actions.retry.why, 'pending');
  await h.deliver();
  assert.deepEqual(calls, [{ path: '/internal/captions/jobs/retry', body: { jobId: 'c1' }, actor: null }]);
  assert.equal((await command(res.body.result.id)).state, 'done');
  const after = (await h.get('/caption%3Ac1')).body.result;
  assert.deepEqual([after.state, after.generation, after.command], ['queued', before.generation + 1, null], 'the new run is already shown');
  const [line] = await audits();
  assert.equal(line.key, 'content:job:caption:c1');
  assert.equal(JSON.parse(line.new_value).action, 'retry');
  assert.equal(line.actor_id, 'u-admin');
});

test('the same request twice is one action; a delivery that arrives twice runs once', async () => {
  await captionJob('c1', 'failed');
  const first = await act('caption:c1', 'retry', { key: 'same-key-1' });
  const again = await act('caption:c1', 'retry', { key: 'same-key-1' });
  assert.deepEqual(again.body, first.body);
  assert.equal(h.sent.length, 1);
  assert.equal((await audits()).length, 1);
  assert.equal((await act('caption:c1', 'cancel', { key: 'same-key-1' })).body.code, 'idempotency_conflict');
  h.sent.push(...h.sent);
  await h.deliver();
  assert.equal(calls.length, 1);
});

test('a delivery that died after the source took the retry does not retry the new run', async () => {
  await captionJob('c1', 'failed');
  const { id } = (await act('caption:c1', 'retry')).body.result;
  // The first delivery got through to the source, then its worker was lost
  await h.env.REPORTS_DB.prepare("UPDATE job_command SET state = 'running', attempts = 1 WHERE id = ?").bind(id).run();
  await change(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1' }, { status: 'transcribing', attempts: 1, updated_at: iso(NOW + 5000) });
  await h.deliver();
  assert.equal(calls.length, 0);
  assert.equal((await command(id)).state, 'done');
});

test('an action on a job that has moved on is refused, before and after it is queued', async () => {
  await captionJob('c1', 'failed');
  const stale = await act('caption:c1', 'retry', { body: { generation: 1, revision: 99 } });
  assert.deepEqual([stale.status, stale.body.code], [409, 'job_changed']);
  const { id } = (await act('caption:c1', 'retry')).body.result;
  await change(h.env.SEARCH_DB, 'caption_jobs', { id: 'c1' }, { status: 'queued', attempts: 0, updated_at: iso(NOW + 5000) });
  await h.deliver();
  assert.equal(calls.length, 0);
  assert.deepEqual([(await command(id)).state, (await command(id)).reason], ['rejected', 'changed']);
});

test('Cancel goes to the source’s own cancel with the admin’s id, and waits for nothing but the run', async () => {
  await captionJob('c1', 'transcribing');
  const head = (await h.head('caption:c1'))!;
  const res = await act('caption:c1', 'cancel', { body: { generation: head.generation, revision: 0 } });
  assert.equal(res.status, 202, 'progress since the page was read does not block a cancel');
  await h.deliver();
  assert.deepEqual(calls, [{ path: '/internal/admin/captions/jobs/c1/cancel', body: null, actor: 'u-admin' }]);
  await job('transcode:v1', 'running', { pipeline: 'media', kind: 'transcode', ref: { videoId: 'v1' } });
  await act('transcode:v1', 'cancel');
  await h.deliver();
  assert.deepEqual(calls[1], { path: '/internal/media/troubleshoot/actions', body: { action: 'cancel', videoId: 'v1', actorId: 'u-admin' }, actor: null });
});

test('what may not be done says why, and nothing is queued', async () => {
  const cases: [string, JobState, Partial<JobSnapshot>, 'retry' | 'cancel', string, number, string][] = [
    ['caption:a', 'running', {}, 'retry', 'admin', 409, 'state'],
    ['caption:b', 'failed', {}, 'retry', 'support', 403, 'forbidden'],
    ['admin:c', 'running', { pipeline: 'admin', kind: 'user.delete-data' }, 'cancel', 'super_admin', 422, 'erasure'],
    ['admin:d', 'running', { pipeline: 'admin', kind: 'channel.transfer' }, 'cancel', 'super_admin', 422, 'erasure'],
    ['admin:e', 'failed', { pipeline: 'imports', kind: 'import.source-sync' }, 'retry', 'admin', 403, 'permission'],
    ['admin:f', 'failed', { pipeline: 'admin', kind: 'csam.contain', scope: 'super' }, 'retry', 'super_admin', 422, 'unsupported'],
    ['admin:g', 'failed', { pipeline: 'admin', kind: 'csam.contain', scope: 'super' }, 'retry', 'admin', 404, 'not_found'],
    ['admin:h', 'failed', { pipeline: 'admin', kind: 'jobs.retry-failed' }, 'retry', 'super_admin', 422, 'unsupported'],
    ['app_index:i', 'failed', { pipeline: 'apps', kind: 'app-index' }, 'retry', 'super_admin', 422, 'unsupported'],
    ['social_post:j', 'queued', { pipeline: 'social', kind: 'social-post' }, 'cancel', 'super_admin', 422, 'unsupported'],
  ];
  for (const [id, state, more, action, role, status, code] of cases) {
    await job(id, state, more);
    const res = await act(id, action, { role });
    assert.deepEqual([id, res.status, res.body.reason ?? res.body.code], [id, status, code]);
  }
  assert.equal(h.sent.length, 0);
  assert.equal((await audits()).length, 0);
});

test('nothing runs while the switch is off or the pipeline is not chosen, and only super admins choose', async () => {
  await job('caption:a', 'failed');
  assert.equal((await h.post('/actions', { pipelines: ['captions'] }, { method: 'PUT', role: 'admin' })).status, 403);
  assert.equal((await h.post('/actions', { pipelines: ['nope'] }, { method: 'PUT', role: 'super_admin' })).status, 400);
  const set = await h.post('/actions', { pipelines: ['social', 'media', 'media'] }, { method: 'PUT', role: 'super_admin' });
  assert.deepEqual(set.body.result, { on: true, pipelines: ['media', 'social'], canManage: true });
  assert.deepEqual((await h.get('/actions')).body.result, { on: true, pipelines: ['media', 'social'], canManage: false });
  assert.equal((await act('caption:a', 'retry')).body.code, 'job_pipeline_off');
  assert.equal((await h.get('/caption%3Aa')).body.result.actions.retry.why, 'pipeline_off');
  assert.equal((await h.post('/retry-failed/preview', { pipeline: 'captions' })).body.code, 'job_pipeline_off');
  const log = await h.env.REPORTS_DB.prepare("SELECT old_value, new_value, actor_id FROM site_settings_log WHERE key = 'jobs-dashboard-actions' ORDER BY created_at DESC, rowid DESC LIMIT 1").first<any>();
  assert.deepEqual([JSON.parse(log.old_value).pipelines.length, JSON.parse(log.new_value), log.actor_id], [16, { pipelines: ['media', 'social'] }, 'u-super_admin']);
  await turnOn(false);
  assert.equal((await act('caption:a', 'retry')).body.code, 'job_actions_off');
});

test('turned off while it waited: the action is refused, not run', async () => {
  await job('caption:a', 'failed');
  const { id } = (await act('caption:a', 'retry')).body.result;
  await turnOn(false);
  await h.deliver();
  assert.deepEqual([(await command(id)).state, (await command(id)).reason, calls.length], ['rejected', 'actions_off', 0]);
});

test('the source’s no is final; its trouble is tried again, then flagged with a Retry of its own', async () => {
  await job('caption:a', 'failed');
  answer = () => Response.json({ success: false, error: 'already running' }, { status: 409 });
  const refused = (await act('caption:a', 'retry')).body.result.id;
  assert.deepEqual(await h.deliver(), { retried: 0 });
  assert.deepEqual([(await command(refused)).state, (await command(refused)).reason], ['rejected', 'refused']);
  assert.equal((await h.get('/caption%3Aa')).body.result.command.reason, 'refused');

  answer = () => new Response('down', { status: 503 });
  const { id } = (await act('caption:a', 'retry')).body.result;
  for (let i = 1; i <= COMMAND_RUNS; i++) {
    assert.equal((await h.deliver({ attempts: i })).retried, i < COMMAND_RUNS ? 1 : 0, `run ${i}`);
    h.sent.push({ v: 1, type: 'command', id });
  }
  h.sent.length = 0;
  assert.equal(calls.length, 1 + COMMAND_RUNS);
  assert.equal((await command(id)).state, 'failed');
  assert.equal(await flag(commandFlag(id)), 'open');

  answer = () => Response.json({ success: true });
  const out = await BUILTIN_RETRIES['job-command']!(h.env, { id }, 'x');
  assert.equal(out.ok, true);
  await h.deliver();
  assert.equal((await command(id)).state, 'done');
  assert.deepEqual(await retryCommand(h.env, id), { ok: false, gone: true });
});

test('a replayed dead letter leaves the DLQ count', async () => {
  await job('dead_letter:q1', 'dlq', { pipeline: 'events', kind: 'dead-letter', ref: { id: 'q1' } });
  await act('dead_letter:q1', 'retry');
  await h.deliver();
  assert.deepEqual(calls[0], { path: '/dlq/replay', body: { id: 'q1' }, actor: null });
  const head = (await h.head('dead_letter:q1'))!;
  assert.deepEqual([head.state, head.reason], ['skipped', 'replayed']);
});

test('one admin cannot flood the queue', async () => {
  for (let i = 0; i <= COMMANDS_PER_MINUTE; i++) await job(`caption:f${i}`, 'failed');
  for (let i = 0; i < COMMANDS_PER_MINUTE; i++) assert.equal((await act(`caption:f${i}`, 'retry')).status, 202);
  assert.equal((await act(`caption:f${COMMANDS_PER_MINUTE}`, 'retry')).status, 429);
  assert.equal((await act(`caption:f${COMMANDS_PER_MINUTE}`, 'retry', { role: 'super_admin' })).status, 202);
});

test('an action whose message was lost is sent again by the tick', async () => {
  await job('caption:a', 'failed');
  h.env.JOBS_QUEUE = { send: async () => { throw new Error('down'); }, sendBatch: async () => { throw new Error('down'); } } as never;
  const { id } = (await act('caption:a', 'retry')).body.result;
  assert.deepEqual(await staleCommands(h.env.REPORTS_DB), { commands: [], bulks: [] });
  assert.deepEqual(await staleCommands(h.env.REPORTS_DB, Date.now() + 30 * 60_000), { commands: [id], bulks: [] });
  await h.env.REPORTS_DB.prepare('UPDATE job_command SET updated_ms = 1').run();
  const sent: any[] = [];
  h.env.JOBS_QUEUE = { sendBatch: async (list: any[]) => void sent.push(...list.map((m) => m.body)) } as never;
  await scheduleJobReads(h.env, false);
  assert.ok(sent.some((m) => m.type === 'command' && m.id === id));
});

// ── Retry all failed: one pipeline ─────────────────────────────────────────

async function failures(): Promise<void> {
  for (let i = 0; i < 120; i++) await job(`caption:c${i}`, 'failed', { channelId: i < 70 ? 'ch1' : 'ch2' });
  await job('caption:ok', 'succeeded');
  await job('caption:run', 'running');
  await job('dead_letter:q1', 'dlq', { kind: 'dead-letter', ref: { id: 'q1' } });
  await job('short_run:s1', 'failed', { pipeline: 'shorts', kind: 'suggestions', ref: { runId: 's1' } });
  await job('admin:x', 'failed', { kind: 'csam.contain', scope: 'super' });
}

test('Retry all needs one pipeline, counts first, and retries only that pipeline’s failures', async () => {
  await failures();
  assert.equal((await h.post('/retry-failed/preview', {})).status, 400);
  assert.equal((await h.post('/retry-failed/preview', { pipeline: 'all' })).status, 400);
  assert.equal((await h.post('/retry-failed/preview', { pipeline: 'captions' }, { role: 'support' })).status, 403);
  const preview = (await h.post('/retry-failed/preview', { pipeline: 'captions' })).body.result;
  assert.deepEqual([preview.pipeline, preview.count, preview.skipped], ['captions', 120, { dead_letter: 1 }]);
  // One that fails after the count is not part of it
  await applyJobOps(h.env.REPORTS_DB, [{ op: 'event', event: { eid: 'late', at: Date.now() + 60_000, seq: 0, job: { id: 'caption:late', src: 'caption', pipeline: 'captions', kind: 'transcribe', state: 'failed', attempt: 1, createdAt: NOW, updatedAt: Date.now() + 60_000, ref: { jobId: 'late' } } } }]);
  assert.equal((await h.post('/retry-failed', { previewId: preview.id }, { role: 'super_admin' })).status, 404, 'only who saw the count may confirm it');
  const run = await h.post('/retry-failed', { previewId: preview.id });
  assert.equal(run.status, 202);
  assert.equal((await h.post('/retry-failed', { previewId: preview.id })).status, 202, 'twice is once');
  assert.equal(h.sent.length, 1);
  await h.deliver();
  assert.equal(calls.length, 120);
  assert.equal(new Set(calls.map((c) => c.body.jobId)).size, 120);
  assert.ok(calls.every((c) => c.path === '/internal/captions/jobs/retry' && /^c\d+$/.test(c.body.jobId)));
  const view = (await h.get(`/retry-failed/${preview.id}`)).body.result;
  assert.deepEqual(view, { id: preview.id, pipeline: 'captions', state: 'done', total: 120, queued: 0, done: 120, rejected: 0, failed: 0 });
  const lines = await audits();
  assert.deepEqual(lines.map((l: any) => [l.key, JSON.parse(l.new_value).details.count]), [['content:job:pipeline:captions', 120]]);
});

test('Retry all keeps to the page’s channel and time, and to what this admin may retry', async () => {
  await failures();
  assert.equal((await h.post('/retry-failed/preview', { pipeline: 'captions', channelId: 'ch1' })).body.result.count, 70);
  assert.equal((await h.post('/retry-failed/preview', { pipeline: 'captions', from: NOW + 10 ** 7 })).body.result.count, 0);
  await job('admin:p', 'failed', { pipeline: 'imports', kind: 'import.source-sync' });
  await job('import_file:p', 'failed', { pipeline: 'imports', kind: 'import-file' });
  const preview = (await h.post('/retry-failed/preview', { pipeline: 'imports' })).body.result;
  assert.deepEqual([preview.count, preview.skipped], [0, { permission: 1, unsupported: 1 }]);
  assert.equal((await h.post('/retry-failed', { previewId: preview.id })).body.code, 'jobs_none_to_retry');
});

test('a count older than ten minutes is asked for again', async () => {
  await job('caption:a', 'failed');
  const { id } = (await h.post('/retry-failed/preview', { pipeline: 'captions' })).body.result;
  await h.env.REPORTS_DB.prepare('UPDATE job_bulk SET created_ms = created_ms - 660000 WHERE id = ?').bind(id).run();
  assert.deepEqual([(await h.post('/retry-failed', { previewId: id })).body.code, h.sent.length], ['preview_expired', 0]);
});

test('a page of a run that is delivered twice queues its jobs once', async () => {
  await failures();
  const { id } = (await h.post('/retry-failed/preview', { pipeline: 'captions' })).body.result;
  await h.post('/retry-failed', { previewId: id });
  h.sent.push({ v: 1, type: 'bulk', id });
  await h.deliver();
  assert.equal((await h.env.REPORTS_DB.prepare('SELECT COUNT(*) AS n FROM job_command').first<{ n: number }>())?.n, 120);
  assert.equal(new Set(calls.map((c) => c.body.jobId)).size, 120);
});
