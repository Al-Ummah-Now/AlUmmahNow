/** The jobs dashboard's logic: links old and new, when it reads again, the order of the list, and what the browser may call. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_JOB_KINDS, JOB_EVENT_CODES, JOB_PIPELINES, JOB_REASONS, JOB_STATES, type JobsPage, type JobSummary } from '@al-ummah/shared-types';
import { upstreamJobsPath } from '../src/lib/api/jobs-proxy';
import { hasFilters, jobsApiQuery, jobsFrom, jobsHref, listKey, readJobsView } from '../src/lib/jobs/query';
import { appendJobs, fromPage, newJobs, refreshJobs } from '../src/lib/jobs/list';
import { pollDelay, POLL_STEPS_MS, Refresher } from '../src/lib/jobs/refresher';
import { withoutJobHeads } from '../src/lib/live/useAdminLive';

const view = (href: string) => {
  const q = new URL(href, 'http://x').searchParams;
  return readJobsView((n) => q.get(n));
};

describe('the page’s address', () => {
  it('keeps the filters and the open job, and reads them back', () => {
    const all = { pipeline: 'captions', state: 'failed', channel: 'ch_1', hours: 24, kind: 'transcribe', job: 'caption:a/b', pageSize: 25 } as const;
    assert.deepEqual(view(jobsHref(all)), all);
    assert.equal(jobsHref({}), '/operations/jobs');
    assert.equal(listKey({ ...all, job: 'x' }), listKey({ ...all, job: undefined }));
    assert.deepEqual([hasFilters({ job: 'x' }), hasFilters({ hours: 1 }), hasFilters({ pageSize: 50 })], [false, true, false]);
  });
  it('opens the earlier page’s links on the same jobs', () => {
    assert.deepEqual(view('/operations/jobs?status=failed'), { state: 'failed' });
    assert.deepEqual(view('/operations/jobs?status=retrying&kind=video.purge'), { state: 'queued', kind: 'video.purge' });
    assert.deepEqual(view('/operations/jobs?status=all&targetKind=channel&targetId=ch1'), { targetKind: 'channel', targetId: 'ch1' });
    assert.deepEqual(view('/operations/jobs'), {});
  });
  it('leaves out what it does not know', () => {
    assert.deepEqual(view('/operations/jobs?pipeline=nope&state=bad&hours=7&channel=a%20b&targetKind=video&status=x'), {});
  });
  it('asks for one fixed start, so later pages cover the same time', () => {
    assert.equal(jobsFrom({ hours: 1 }, 10_000_000), 6_400_000);
    assert.equal(jobsFrom({}, 1), undefined);
    assert.deepEqual(jobsApiQuery({ pipeline: 'mail', channel: 'c', job: 'x' }, 5), { pipeline: 'mail', state: undefined, channelId: 'c', kind: undefined, targetKind: undefined, targetId: undefined, from: 5 });
  });
});

describe('when it reads again', () => {
  function clock(live = true) {
    let now = 1_000_000;
    let timers: { at: number; fn: () => void }[] = [];
    const reads: number[] = [];
    const state = { ready: true, ms: 0 };
    const start = now;
    const r = new Refresher({
      gapMs: 5000,
      ready: () => state.ready,
      now: () => now,
      random: () => 0.5,
      setTimeout: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
      clearTimeout: (h) => { timers = timers.filter((t) => t !== h); },
      run: () => { reads.push(now - start); return state.ms ? new Promise((done) => timers.push({ at: now + state.ms, fn: done })) : Promise.resolve(); },
    });
    const pass = async (ms: number) => {
      const end = now + ms;
      for (;;) {
        await new Promise((done) => setImmediate(done));
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        now = Math.max(now, next.at);
        next.fn();
      }
      now = end;
    };
    if (live) r.setLive(true);
    else r.start();
    return { r, reads, state, pass };
  }

  it('live: nothing without a hint, and a burst of hints is one read every five seconds', async () => {
    const { r, reads, pass } = clock();
    await pass(60_000);
    assert.deepEqual(reads, [0]);
    for (let i = 0; i < 19; i++) { r.hint(); await pass(500); }
    assert.deepEqual(reads, [0, 60_000, 65_000]);
    await pass(60_000);
    assert.deepEqual(reads, [0, 60_000, 65_000, 70_000], 'the last hint is not lost');
  });
  it('not live: 5, 10, 20, 40, then every 60 seconds; back on the socket it reads once', async () => {
    const { r, reads, pass } = clock(false);
    await pass(200_000);
    assert.deepEqual(reads, [0, 5000, 15_000, 35_000, 75_000, 135_000, 195_000]);
    r.setLive(true);
    await pass(300_000);
    assert.equal(reads.length, 8);
    r.setLive(false);
    await pass(5000);
    assert.equal(reads.length, 9, 'the wait starts again from five seconds');
    assert.deepEqual([pollDelay(0, () => 0), pollDelay(99, () => 1)], [4000, POLL_STEPS_MS.at(-1)! * 1.2]);
  });
  it('hidden or offline: no reads; back: one at once', async () => {
    const { r, reads, state, pass } = clock(false);
    await pass(0);
    state.ready = false;
    r.hint();
    await pass(600_000);
    assert.equal(reads.length, 1);
    state.ready = true;
    r.now();
    await pass(0);
    assert.deepEqual(reads, [0, 600_000]);
  });
  it('one read at a time; what changed during a read is read after it', async () => {
    const { r, reads, state, pass } = clock();
    await pass(0);
    state.ms = 2000;
    r.now();
    await pass(100);
    r.now();
    r.hint();
    await pass(100);
    assert.equal(reads.length, 2);
    await pass(2000);
    assert.equal(reads.length, 3);
    r.stop();
    r.hint();
    await pass(60_000);
    assert.equal(reads.length, 3);
  });
});

const job = (id: string, over: Partial<JobSummary> = {}): JobSummary => ({ id, pipeline: 'captions', kind: 'transcribe', item: null, channel: null, state: 'running', phase: null, reason: null, attempt: 1, maxAttempts: null, progress: null, createdAt: 1, updatedAt: 1, startedAt: null, finishedAt: null, nextRunAt: null, ...over });
const page = (jobs: JobSummary[], over: Partial<JobsPage> = {}): JobsPage => ({ asOf: 1, jobs, nextCursor: null, total: jobs.length, ...over });

describe('the list', () => {
  it('takes the fresh page as it is when nobody is reading', () => {
    const shown = refreshJobs(fromPage(page([job('a'), job('b')])), page([job('c'), job('a')]), false);
    assert.deepEqual(shown.rows.map((j) => j.id), ['c', 'a']);
  });
  it('while read: rows change in place, none moves, new ones wait', () => {
    const before = fromPage(page([job('a'), job('b')], { nextCursor: 'n' }));
    const held = refreshJobs(before, page([job('c'), job('b', { state: 'failed' }), job('a')]), true);
    assert.deepEqual(held.rows.map((j) => [j.id, j.state]), [['a', 'running'], ['b', 'failed']]);
    assert.equal(newJobs(held), 1);
    assert.equal(held.nextCursor, 'n');
    assert.deepEqual(refreshJobs(held, held.waiting!, false).rows.map((j) => j.id), ['c', 'b', 'a']);
    assert.equal(newJobs(refreshJobs(before, page([job('b'), job('a')]), true)), 0, 'a new order alone is not news');
  });
  it('adds a later page once', () => {
    const more = appendJobs(fromPage(page([job('a'), job('b')])), page([job('b'), job('c')], { nextCursor: 'z' }));
    assert.deepEqual([more.rows.map((j) => j.id), more.nextCursor], [['a', 'b', 'c'], 'z']);
  });
});

describe('what the browser may call', () => {
  it('the dashboard’s routes, with the job id encoded whole', () => {
    assert.equal(upstreamJobsPath('GET', ['list'], '?state=failed'), '/api/ops/jobs?state=failed');
    assert.equal(upstreamJobsPath('GET', ['summary'], '?zone=UTC'), '/api/ops/jobs/summary?zone=UTC');
    assert.equal(upstreamJobsPath('GET', ['job', 'release_note:a/b@v1']), '/api/ops/jobs/release_note%3Aa%2Fb%40v1');
    assert.equal(upstreamJobsPath('GET', ['job', 'x', 'attempts', '3', 'events']), '/api/ops/jobs/x/attempts/3/events');
    assert.equal(upstreamJobsPath('POST', ['job', 'x', 'cancel']), '/api/ops/jobs/x/cancel');
    assert.equal(upstreamJobsPath('POST', ['retry-failed', 'preview']), '/api/ops/jobs/retry-failed/preview');
  });
  it('and nothing else', () => {
    for (const [method, ...path] of [['GET', 'overview'], ['DELETE', 'job', 'x'], ['POST', 'job', 'x'], ['POST', 'list'], ['GET', 'job', '..', 'attempts'], ['GET', 'job', 'x', 'secrets'], ['GET', 'job', 'x', 'attempts', 'a', 'events'], ['GET']] as [string, ...string[]][]) {
      assert.equal(upstreamJobsPath(method, path), null, `${method} ${path.join('/')}`);
    }
  });
});

describe('hints', () => {
  const update = (kinds: string[], resync = false) => ({ topic: 'jobs', seq: 1, at: 1, events: kinds.map((kind) => ({ kind })), ...(resync ? { resync } : {}) }) as unknown as Parameters<typeof withoutJobHeads>[0];
  it('pages that follow admin jobs do not hear every job of the platform', () => {
    assert.equal(withoutJobHeads(update(['job-head', 'job-head'])), null);
    assert.deepEqual(withoutJobHeads(update(['job-head', 'job']))!.events.map((e) => e.kind), ['job']);
    assert.ok(withoutJobHeads(update([], true)));
  });
});

for (const lang of ['en', 'ar'] as const) {
  describe(`words (${lang})`, async () => {
    const { createTranslator } = await import('../src/i18n/translate');
    const { attemptText, eventText, kindText, pipelineText, reasonText, stateText } = await import('../src/lib/jobs/words');
    const t = createTranslator(lang);
    const sources = readFileSync(join(__dirname, '../../../packages/shared-types/src/jobs-dashboard/sources.ts'), 'utf8');
    const kinds = new Set([...sources.matchAll(/pipeline: '[a-z]+',\s+kind: (?:r\.kind === 'translate' \? )?'([a-z]+-?[a-z]*)'(?: : '([a-z]+)')?,/g)].flatMap((m) => [m[1]!, ...(m[2] ? [m[2]] : [])]));
    for (const [, k] of sources.matchAll(/mail\('([a-z-]+)'/g)) kinds.add(k!);
    for (const k of ['audio-track', 'audio-package', 'scheduled-publish', 'app-index', 'dead-letter']) kinds.add(k);

    it('a job that ran is never called not started, even when its source does not count attempts', () => {
      const line = (over: Partial<JobSummary>) => attemptText(t, lang, job('a', { attempt: 0, ...over }));
      assert.equal(line({ state: 'queued' }), t('jobsDash.notStarted'));
      assert.equal(line({ state: 'waiting' }), t('jobsDash.notStarted'));
      for (const state of ['running', 'failed', 'dlq', 'succeeded', 'cancelled'] as const) assert.equal(line({ state }), '', state);
      assert.match(line({ state: 'running', progress: 31 }), lang === 'en' ? /^31%$/ : /^٣١٪/);
      assert.ok(line({ state: 'failed', attempt: 3, maxAttempts: 3 }).length > 3);
    });
    it('every pipeline, state, log line and reason has its words', () => {
      for (const p of JOB_PIPELINES) assert.ok(pipelineText(t, p) && !pipelineText(t, p).includes('.'), p);
      for (const s of JOB_STATES) assert.ok(stateText(t, s) && !stateText(t, s).includes('.'), s);
      for (const e of JOB_EVENT_CODES) assert.ok(!eventText(t, { at: 1, code: e, phase: null, reason: null, progress: null }).startsWith('jobsDash.'), e);
      for (const r of JOB_REASONS) assert.ok(!reasonText(t, r).includes(r) || lang === 'en', r);
      for (const r of [...sources.matchAll(/(?:reason|\?|:) '([a-z]+_[a-z_]+)'/g)].map((m) => m[1]!).filter((r) => !/^waiting_/.test(r) && !['waiting_budget', 'stopped_budget', 'check_failed_'].includes(r))) assert.ok(!reasonText(t, r).includes(r), `${r} has no words`);
    });
    it('every kind of job has a name', () => {
      assert.ok(kinds.size > 25, [...kinds].join());
      for (const k of [...kinds, ...ADMIN_JOB_KINDS]) assert.notEqual(kindText(t, k), k, k);
      assert.equal(kindText(t, 'not-built-yet'), 'not-built-yet');
    });
  });
}
