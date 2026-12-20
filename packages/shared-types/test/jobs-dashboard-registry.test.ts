/** Every background job has a place on the jobs dashboard: admin job kinds, queue messages, consumed queues, sources. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_JOB_PIPELINES, MESSAGE_PIPELINES, QUEUE_PIPELINES, queueBaseName } from '../src/jobs-dashboard/registry.ts';
import { JOB_PIPELINES, JOB_STATES, JOB_STATE_FILTERS, jobStateFilterOf } from '../src/jobs-dashboard/model.ts';
import { JOB_SOURCES, jobMayCancel, jobRetrySpec, readJobRow } from '../src/jobs-dashboard/sources.ts';
import type { JobHead, JobState } from '../src/jobs-dashboard/model.ts';

const APPS = join(import.meta.dirname, '../../../apps');

test('every admin job kind has a pipeline', () => {
  const list = readFileSync(join(import.meta.dirname, '../src/admin-content.ts'), 'utf8').split('ADMIN_JOB_KINDS = [')[1]!.split('] as const')[0]!;
  assert.deepEqual(Object.keys(ADMIN_JOB_PIPELINES).sort(), [...list.matchAll(/^\s+'([a-z.-]+)',/gm)].map((m) => m[1]!).sort());
});

test('every queue message has a pipeline', () => {
  // Read as text: node runs these tests without transforming TypeScript enums
  const body = readFileSync(join(import.meta.dirname, '../src/queue.ts'), 'utf8').split('enum MessageType {')[1]!.split('\n}')[0]!;
  const names = [...body.matchAll(/^ {2}([A-Z]\w+)(?: = \d+)?,/gm)].map((m) => m[1]!);
  assert.ok(names.length > 80);
  assert.deepEqual(Object.keys(MESSAGE_PIPELINES).sort(), names.sort());
});

test('every queue a Worker consumes has a pipeline or a reason', () => {
  const queues = new Set<string>();
  for (const app of readdirSync(APPS)) {
    for (const file of ['wrangler.jsonc', 'wrangler.qa.jsonc']) {
      const path = join(APPS, app, file);
      if (!existsSync(path)) continue;
      const text = readFileSync(path, 'utf8');
      for (const block of text.matchAll(/"consumers"\s*:\s*\[([\s\S]*?)\n\s*\]/g)) for (const m of block[1]!.matchAll(/"queue"\s*:\s*"([^"]+)"/g)) queues.add(queueBaseName(m[1]!));
    }
  }
  assert.ok(queues.size > 10, `found ${queues.size} queues`);
  assert.deepEqual([...queues].filter((q) => !QUEUE_PIPELINES[q]), []);
});

test('every pipeline is fed by a source', () => {
  const fed = new Set<string>([...Object.values(ADMIN_JOB_PIPELINES), 'dub', 'publish', 'apps']);
  for (const [src, source] of Object.entries(JOB_SOURCES)) {
    if ('read' in source) fed.add((source.read as (r: object, id: string, at: number) => { pipeline: string } | null)({ status: 'failed', state: 'failed', kind: 'channel.purge' }, 'x', 1)?.pipeline ?? src);
  }
  assert.deepEqual(JOB_PIPELINES.filter((p) => !fed.has(p)), []);
});

test('every state is behind exactly one filter', () => {
  const all = Object.values(JOB_STATE_FILTERS).flat();
  assert.deepEqual([...all].sort(), [...JOB_STATES].sort());
  assert.equal(jobStateFilterOf('retrying'), 'queued');
});

const AT = Date.UTC(2026, 11, 13, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const row = (src: string, id: string, r: object) => readJobRow(src, id, JSON.stringify({ created_at: iso(AT), updated_at: iso(AT), ...r }), AT)!;

test('an admin job keeps its kind\'s pipeline; child safety work is super admins\' only', () => {
  const scan = row('admin', 'j1', { kind: 'duplicates.scan', target_kind: 'duplicates', target_id: 'all', status: 'running', attempts: 1 });
  assert.deepEqual([scan.id, scan.pipeline, scan.scope, scan.state], ['admin:j1', 'duplicates', 'admin', 'running']);
  assert.equal(row('admin', 'j2', { kind: 'csam.contain', target_kind: 'video', target_id: 'v', status: 'queued' }).scope, 'super');
  assert.equal(row('admin', 'j3', { kind: 'channel.purge', target_kind: 'channel', target_id: 'ch_1', status: 'queued' }).channelId, 'ch_1');
});

test('a budget hold waits, it is neither queued nor failed', () => {
  const job = row('caption', 'c1', { kind: 'transcribe', video_id: 'v1', channel_id: 'ch', status: 'waiting_budget', attempts: 2, cost_usd: 0.0123 });
  assert.deepEqual([job.state, job.reason, job.run, job.costMicros], ['waiting', 'budget', '2', 12_300]);
});

test('a short suggestion somebody cancelled is cancelled, though its row says failed', () => {
  assert.equal(row('short_run', 'r1', { video_id: 'v', status: 'failed', error: 'cancelled', round: 1 }).state, 'cancelled');
  assert.equal(row('short_run', 'r1', { video_id: 'v', status: 'failed', error: 'no_transcript', round: 1 }).reason, 'no_transcript');
});

test('a rejected video is a successful check; a check that could not run is the failure', () => {
  const base = { subject_type: 'video', subject_id: 'v1', cost_usd: 0.002 };
  assert.equal(row('review', 'r1', { ...base, status: 'rejected' }).state, 'succeeded');
  const failed = row('review', 'r1', { ...base, status: 'in_review', hold_cause: 'check_failed' });
  assert.deepEqual([failed.state, failed.reason], ['failed', 'check_failed']);
  assert.equal(row('review', 'r1', { ...base, status: 'in_review', escalate: 1 }).scope, 'super');
});

test('reading an outage is a check that worked', () => {
  assert.equal(row('probe', 'web', { state: 'major', raw: 'major', checked_at: iso(AT) }).state, 'succeeded');
  assert.equal(row('probe', 'web', { state: 'operational', raw: 'unknown', checked_at: iso(AT) }).state, 'failed');
});

test('no adapter lets a source\'s own text through', () => {
  const secret = 'upload My Holiday.mp4 for someone@example.com at https://x.example/?token=abc failed';
  for (const [src, source] of Object.entries(JOB_SOURCES)) {
    if (!('read' in source)) continue;
    const job = readJobRow(src, 'id1', JSON.stringify({ kind: 'channel.purge', status: 'failed', state: 'failed', raw: 'unknown', error: secret, last_error: secret, detail: secret, stop_reason: secret, reason: secret, error_code: secret, failing: 1, entity_title: secret, source_url: secret, file_name: secret }), AT);
    if (job) assert.doesNotMatch(JSON.stringify(job), /example|Holiday|token/, src);
  }
});

test('unreadable rows and unknown sources are refused', () => {
  assert.equal(readJobRow('nope', 'x', '{}', AT), null);
  assert.equal(readJobRow('admin', 'x', '{', AT), null);
  assert.equal(readJobRow('constructor', 'x', '{}', AT), null);
});

const head = (src: string, state: JobState, ref: object, kind = 'x') => ({ src, state, kind, ref: JSON.stringify(ref) }) as Pick<JobHead, 'src' | 'state' | 'ref' | 'kind'>;

test('Retry names the source\'s own retry, for failed jobs only', () => {
  assert.deepEqual(jobRetrySpec(head('caption', 'failed', { jobId: 'c1' })), { kind: 'service', service: 'api-videos', path: '/internal/captions/jobs/retry', body: { jobId: 'c1' } });
  assert.equal(jobRetrySpec(head('caption', 'running', { jobId: 'c1' })), null);
  assert.equal(jobRetrySpec(head('caption', 'cancelled', { jobId: 'c1' })), null);
  assert.ok(jobRetrySpec(head('admin', 'cancelled', { jobId: 'j' }, 'duplicates.scan')));
  assert.equal(jobRetrySpec(head('pull', 'failed', {})), null, 'a pull job\'s address is never used again');
  assert.equal(jobRetrySpec(head('caption', 'dlq', { jobId: 'c1' })), null, 'a dead letter is inspected in Errors first');
});

test('Cancel is offered where the source has one', () => {
  assert.equal(jobMayCancel(head('caption', 'waiting', {})), true);
  assert.equal(jobMayCancel(head('caption', 'failed', {})), false);
  assert.equal(jobMayCancel(head('social_post', 'queued', {})), false);
});

test('an X post waiting for the month cap is "waiting" with its reason for the admin (Studio only says "Waiting")', () => {
  const waiting = row('social_post', 'sd1', { channel_id: 'c1', network: 'x', status: 'queued', last_error: 'x_budget_reached' });
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.reason, 'x_budget_reached');
  // Held 'blocked' by the cap before posts waited queued: the same
  assert.equal(row('social_post', 'sd2', { channel_id: 'c1', network: 'x', status: 'blocked', last_error: 'x_budget_reached' }).state, 'waiting');
  // A plain queued post and an admin pause are as before
  assert.equal(row('social_post', 'sd3', { channel_id: 'c1', network: 'x', status: 'queued' }).state, 'queued');
  assert.equal(row('social_post', 'sd4', { channel_id: 'c1', network: 'x', status: 'blocked', last_error: 'paused_by_admin' }).state, 'failed');
});
