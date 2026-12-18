/** The jobs projection's reducer (docs/admin/JOBS-DASHBOARD.md): runs, attempts, late and repeated changes, counts and spend. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectJob } from '../src/jobs-dashboard/reducer.ts';
import { jobReason } from '../src/jobs-dashboard/reasons.ts';
import type { JobProjection } from '../src/jobs-dashboard/reducer.ts';
import type { JobHead, JobSnapshot } from '../src/jobs-dashboard/model.ts';

const T = Date.UTC(2026, 11, 13, 12);
let n = 0;
const snap = (over: Partial<JobSnapshot>): JobSnapshot => ({ id: 'caption:c1', src: 'caption', pipeline: 'captions', kind: 'transcribe', state: 'queued', createdAt: T, updatedAt: T, ...over });

/** Applies changes a second apart; returns every step */
function run(steps: (Partial<JobSnapshot> & { seq?: number; at?: number; eid?: string })[]): JobProjection[] {
  let head: JobHead | null = null;
  return steps.map((s, i) => {
    const { seq, at, eid, ...job } = s;
    const when = at ?? T + i * 1000;
    const out = projectJob(head, { eid: eid ?? `e${++n}`, at: when, seq: seq ?? i + 1, job: snap({ updatedAt: when, ...job }) });
    head = out.head;
    return out;
  });
}
const last = (steps: Parameters<typeof run>[0]) => run(steps).at(-1)!;

test('queued, running, done is one run with one attempt', () => {
  const steps = run([{}, { state: 'running', attempt: 1 }, { state: 'succeeded', attempt: 1 }]);
  assert.deepEqual(steps.map((s) => s.line?.code), ['created', 'started', 'succeeded']);
  const h = steps.at(-1)!.head;
  assert.deepEqual([h.generation, h.attempt, h.attempt_seq, h.counted_gen, h.revision], [1, 1, 1, 1, 3]);
  assert.equal(h.finished_ms, T + 2000);
  assert.equal(h.queued_ms, null);
  assert.equal(steps[1]!.attempts[0]!.started_ms, T + 1000);
});

test('a second delivery closes the first attempt as failed and opens the next', () => {
  const steps = run([{}, { state: 'running', attempt: 1 }, { state: 'retrying', attempt: 1, reason: 'timeout', nextRunAt: T + 60_000 }, { state: 'running', attempt: 2 }]);
  assert.equal(steps[2]!.head.queued_ms, T + 60_000, 'a retry waits from when it may run');
  const end = steps.at(-1)!;
  assert.equal(end.head.attempt_seq, 2);
  assert.equal(end.head.generation, 1);
  assert.deepEqual(end.attempts.map((a) => [a.seq, a.state, a.reason]), [[1, 'failed', 'timeout'], [2, 'running', null]]);
  assert.equal(steps[2]!.attempts[0]!.finished_ms, T + 2000, 'a try that failed is over while the job waits for the next');
  assert.deepEqual(end.attempts.map((a) => a.finished_ms), [T + 2000, null], 'it ended when it failed, not when the next one started');
});

test('work after an end is a new run, counted again', () => {
  const steps = run([{ state: 'running', attempt: 3 }, { state: 'failed', attempt: 3, reason: 'timeout' }, { state: 'queued', attempt: 0 }, { state: 'running', attempt: 1 }, { state: 'succeeded', attempt: 1 }]);
  const h = steps.at(-1)!.head;
  assert.deepEqual([h.generation, h.attempt, h.attempt_seq, h.counted_gen], [2, 1, 2, 2]);
  assert.equal(h.reason, null, 'the old failure is not the new run\'s');
  assert.deepEqual(steps.map((s) => s.head.counted_gen), [0, 1, 1, 1, 2]);
});

test('another run token replaces a run that never ended', () => {
  const end = last([{ state: 'running', attempt: 1, run: 'a' }, { state: 'queued', attempt: 0, run: 'b' }]);
  assert.equal(end.head.generation, 2);
  assert.deepEqual(end.attempts.map((a) => [a.seq, a.state, a.reason]), [[1, 'cancelled', 'replaced'], [2, 'queued', null]]);
  assert.equal(end.head.counted_gen, 0, 'a replaced run neither succeeded nor failed');
});

test('a dead letter renames the failure and is not counted twice', () => {
  const end = last([{ state: 'failed', attempt: 4 }, { state: 'dlq', attempt: 4 }]);
  assert.deepEqual([end.head.state, end.head.generation, end.head.counted_gen], ['dlq', 1, 1]);
});

test('skips and cancels are not counted; a success that beat the cancel is', () => {
  assert.equal(last([{ state: 'running' }, { state: 'cancelled' }]).head.counted_gen, 0);
  assert.equal(last([{ state: 'running' }, { state: 'skipped' }]).head.counted_gen, 0);
  assert.equal(last([{ state: 'running' }, { state: 'cancelled' }, { state: 'succeeded' }]).head.counted_gen, 1);
});

test('the same change twice changes nothing', () => {
  const out = last([{ state: 'running', seq: 1, at: T }, { state: 'running', seq: 1, at: T }]);
  assert.equal(out.changed, false);
  assert.equal(out.line, null);
  const direct = last([{ state: 'failed', seq: 0, at: T, eid: 'x' }, { state: 'failed', seq: 0, at: T, eid: 'x' }]);
  assert.equal(direct.changed, false);
});

test('a row written again with nothing new is no change', () => {
  const out = last([{ state: 'failed', finishedAt: T }, { state: 'failed', finishedAt: T }]);
  assert.equal(out.changed, false);
  assert.equal(out.line, null);
});

test('two worker events in the same millisecond both count', () => {
  const out = last([{ state: 'queued', seq: 0, at: T }, { state: 'running', seq: 0, at: T }]);
  assert.equal(out.changed, true);
  assert.equal(out.head.state, 'running');
});

test('a late worker event adds a line and leaves the job alone', () => {
  const steps = run([{ state: 'succeeded', seq: 0, at: T + 5000 }, { state: 'running', seq: 0, at: T }]);
  const out = steps[1]!;
  assert.equal(out.changed, false);
  assert.equal(out.head.state, 'succeeded');
  assert.equal(out.line?.code, 'late');
  assert.equal(out.line?.at_ms, T);
});

test('an outbox change read after the dead letter keeps the dead letter', () => {
  const out = run([{ state: 'dlq', seq: 0, at: T + 5000 }, { state: 'failed', seq: 9, at: T }])[1]!;
  assert.equal(out.head.state, 'dlq');
  assert.equal(out.line?.code, 'late');
});

test('spend grows by the difference, and starts again when the source does', () => {
  const steps = run([{ state: 'running', costMicros: 0 }, { state: 'running', costMicros: 4000 }, { state: 'failed', costMicros: 5000 }, { state: 'queued', costMicros: 0 }, { state: 'succeeded', costMicros: 7000 }]);
  assert.deepEqual(steps.map((s) => s.head.spend), [0, 4000, 5000, 5000, 12_000]);
  assert.equal(last([{ state: 'failed', costMicros: 5000 }, { state: 'queued', costMicros: 5000 }, { state: 'succeeded', costMicros: 6000 }]).head.spend, 6000, 'a source that keeps its total');
});

test('queued work waits from when it was queued; held work does not wait for a worker', () => {
  const steps = run([{ state: 'waiting' }, { state: 'queued' }, { state: 'queued', phase: 'page' }]);
  assert.deepEqual(steps.map((s) => s.head.queued_ms), [null, T + 1000, T + 1000]);
});

test('progress lines say progress and keep the state', () => {
  const steps = run([{ state: 'running', progress: 10 }, { state: 'running', progress: 20 }, { state: 'running', progress: 20, phase: 'upload' }]);
  assert.deepEqual(steps.map((s) => s.line?.code), ['started', 'progress', 'phase']);
});

test('a job first seen after it ended is counted once, where it ended', () => {
  const out = last([{ state: 'failed', finishedAt: T - 3600_000, updatedAt: T - 3600_000 }]);
  assert.equal(out.head.counted_gen, 1);
  assert.equal(out.head.finished_ms, T - 3600_000);
});

test('reasons are codes, never a source\'s text', () => {
  assert.equal(jobReason('cdn_unreachable'), 'cdn_unreachable');
  assert.equal(jobReason('timeout'), 'timeout');
  assert.equal(jobReason('mahmoud'), 'unknown', 'a lone word could be a name');
  assert.equal(jobReason('Request to https://x.example/a?token=1 timed out'), 'timeout');
  assert.equal(jobReason('Resend 429: too many requests for someone@example.com'), 'rate_limited');
  assert.equal(jobReason('D1_ERROR: no such table'), 'storage');
  assert.equal(jobReason('Something odd about My Video.mp4'), 'unknown');
  assert.equal(jobReason(''), null);
  assert.equal(jobReason(null), null);
});
