/** The jobs dashboard as rendered, against a fake API: what it reads and when, the four states, the list, a job's details, and its actions. */
import { stubModule } from './support/next-navigation-stub';
import { textWithoutPopovers } from './support/visible-text';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { JOB_PIPELINES, type JobDetail, type JobsSummary, type JobSummary } from '@al-ummah/shared-types';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

// The address is the page's state: Next tells its readers of a pushState, and so does this
const readers = new Set<() => void>();
stubModule('next/navigation', {
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => '/operations/jobs',
  useSearchParams: () => new URLSearchParams(React.useSyncExternalStore((fn) => (readers.add(fn), () => readers.delete(fn)), () => window.location.search)),
});

const NOW = Date.now();
const summary = (over: Partial<JobsSummary> = {}): JobsSummary => ({
  asOf: NOW,
  zone: 'UTC',
  pipelines: JOB_PIPELINES.map((pipeline) => ({ pipeline, running: 0, queued: pipeline === 'captions' ? 3 : 0, waiting: 0, failed: pipeline === 'captions' ? 12 : 0, dlq: 0, oldestQueuedAt: pipeline === 'captions' ? NOW - 7 * 60_000 : null, spendMicros: 0 })),
  totals: { succeeded: 1264, failed: 16, failureRate: 0.0125, oldest: { pipeline: 'captions', at: NOW - 7 * 60_000 }, spendMicros: 4_210_000 },
  hours: Array.from({ length: 24 }, (_, i) => ({ at: NOW - (23 - i) * 3_600_000, succeeded: i, failed: 1 })),
  sources: [{ name: 'search', readAt: NOW, behind: false }],
  ...over,
});
const job = (id: string, over: Partial<JobSummary> = {}): JobSummary => ({ id, pipeline: 'captions', kind: 'transcribe', item: { kind: 'video', id: `v-${id}`, title: `Video ${id}` }, channel: { id: 'ch1', name: 'Nur' }, state: 'running', phase: 'transcribing', reason: null, attempt: 1, maxAttempts: 3, progress: 68, createdAt: NOW, updatedAt: NOW, startedAt: NOW, finishedAt: null, nextRunAt: null, ...over });
const detail = (id: string, over: Partial<JobDetail> = {}): JobDetail => ({
  ...job(id, { state: 'failed', reason: 'timeout', attempt: 3, progress: null }),
  asOf: NOW,
  generation: 2,
  revision: 9,
  spendMicros: 4200,
  current: { seq: 4, run: 2, attempt: 3, state: 'failed', reason: 'timeout', startedAt: NOW, finishedAt: NOW, lines: [{ at: NOW, code: 'started', phase: null, reason: null, progress: null }, { at: NOW, code: 'failed', phase: null, reason: 'timeout', progress: null }], nextAfter: null },
  previousAttempts: 3,
  partial: false,
  actions: { retry: { allowed: true, why: null }, cancel: { allowed: false, why: 'state' } },
  command: null,
  links: { item: '/videos/v1', errors: '/errors/e1', source: '/operations/caption-jobs' },
  ...over,
});

type Call = { method: string; path: string; query: URLSearchParams; body: unknown; headers: Record<string, string> };
let calls: Call[] = [];
let answers: Record<string, (call: Call) => unknown> = {};
const fail = (status: number, code: string) => new Response(JSON.stringify({ success: false, code, error: code }), { status });

describe('the jobs dashboard', () => {
  let dom: JSDOM;
  let unmount: () => Promise<void> = async () => undefined;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/operations/jobs', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'CustomEvent', 'getComputedStyle', 'HTMLDialogElement'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.CSS = { escape: (s: string) => s };
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const w = dom.window as unknown as Window & { HTMLDialogElement: { prototype: Record<string, unknown> } };
    w.scrollTo = () => undefined;
    (w as unknown as { Element: { prototype: Record<string, unknown> } }).Element.prototype.scrollIntoView = () => undefined;
    w.HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
    for (const name of ['pushState', 'replaceState'] as const) {
      const real = w.history[name].bind(w.history);
      w.history[name] = (...args) => { real(...args); readers.forEach((fn) => fn()); };
    }
    w.addEventListener('popstate', () => readers.forEach((fn) => fn()));
    g.fetch = async (input: string, init: RequestInit = {}) => {
      const url = new URL(String(input), 'http://localhost');
      if (!url.pathname.startsWith('/api/jobs/')) return new Response('{}', { status: 503 });
      const path = decodeURIComponent(url.pathname.slice('/api/jobs/'.length));
      const call: Call = { method: init.method ?? 'GET', path, query: url.searchParams, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> };
      calls.push(call);
      const result = await (answers[`${call.method} ${path}`] ?? (() => fail(404, 'not_found')))(call);
      return result instanceof Response ? result : new Response(JSON.stringify({ success: true, result }), { status: 200 });
    };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls = [];
    answers = {
      'GET summary': () => summary(),
      'GET list': () => ({ asOf: NOW, jobs: [job('a'), job('b', { state: 'failed', reason: 'timeout' })], nextCursor: null, total: 2 }),
      'GET actions': () => ({ on: true, pipelines: ['captions'], canManage: false }),
    };
    dom.window.history.replaceState(null, '', '/operations/jobs');
  });
  afterEach(() => unmount());

  const settle = async () => { for (let i = 0; i < 6; i++) await React.act(async () => new Promise((done) => setTimeout(done, 4))); };
  async function mount(locale: 'en' | 'ar' = 'en', superAdmin = false, pageSize?: number) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { JobsDashboard } = await import('../src/components/jobs-dashboard/JobsDashboard');
    const box = document.createElement('div');
    document.body.appendChild(box);
    const root = createRoot(box);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(JobsDashboard, { superAdmin, pageSize }))));
    unmount = async () => { await React.act(async () => root.unmount()); box.remove(); unmount = async () => undefined; };
    const q = (id: string) => box.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const text = (id: string) => (q(id) ? textWithoutPopovers(q(id)!).replace(/\s+/g, ' ').trim() : null);
    const click = async (el: HTMLElement | null) => {
      assert.ok(el, 'nothing to press');
      await React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
      await settle();
    };
    const choose = async (id: string, value: string) => {
      await click(q(id));
      await click(box.querySelector(`[data-testid="${id}-list"] [role="option"][data-value="${value}"]`));
    };
    return { box, q, text, click, choose };
  }
  const opened = async (...args: Parameters<typeof mount>) => {
    const page = await mount(...args);
    await settle();
    return page;
  };
  const asked = (path: string) => calls.filter((c) => c.path === path);

  for (const locale of ['en', 'ar'] as const) {
    it(`the rows per read are in the address, so a link shows as many (${locale})`, async () => {
      const limit = () => asked('list').at(-1)!.query.get('limit');
      const page = await opened(locale);
      assert.deepEqual([limit(), dom.window.location.search], ['10', '']);
      await page.choose('jobs-page-size', '50');
      assert.deepEqual([limit(), dom.window.location.search], ['50', '?pageSize=50']);
      await page.choose('jobs-filter-state', 'failed');
      assert.equal(dom.window.location.search, '?pageSize=50&state=failed', 'a filter keeps it');
      await unmount();
      await opened(locale);
      assert.equal(limit(), '50');
      await unmount();
      // The size this admin chose before, from the server
      dom.window.history.replaceState(null, '', '/operations/jobs');
      await opened(locale, false, 25);
      assert.deepEqual([limit(), dom.window.location.search], ['25', '?pageSize=25']);
    });
  }

  it('loading first, then the figures, the pipelines and the list', async () => {
    let ready = () => undefined as void;
    const wait = new Promise<void>((done) => { ready = done; });
    answers['GET summary'] = () => wait.then(() => summary());
    const page = await opened();
    assert.ok(page.q('jobs-loading'));
    ready();
    await settle();
    assertNoElement(page.q('jobs-loading'));
    assert.equal(page.text('jobs-throughput-value'), '1.2K');
    assert.equal(page.text('jobs-failure-rate-value'), '1.25%');
    assert.equal(page.text('jobs-oldest-wait-value'), '7 min');
    assert.equal(page.text('jobs-spend-value'), '$4.21');
    assert.equal(page.text('jobs-list-title'), 'Live jobs (2)');
    assert.equal(page.box.querySelectorAll('[data-testid="job-row"]').length, 2);
    assert.match(page.text('job-row')!, /Video a.*Captions, Nur|Video a.*Captions.*Nur/);
    assert.match(page.text('job-row')!, /Running.*Writing the captions.*Attempt 1 of 3.*68%/);
    await page.click(page.q('jobs-pipelines-all'));
    assert.equal(page.box.querySelectorAll('[data-testid^="jobs-pipeline-"]').length, 16);
    assert.equal(asked('list').length, 1, 'one read for one opening');
  });

  it('in Arabic: no Latin but ids, and Arabic digits', async () => {
    answers['GET list'] = () => ({ asOf: NOW, jobs: [job('a', { item: null, channel: null }), job('b', { item: null, channel: null, state: 'dlq', reason: 'gave_up' })], nextCursor: null, total: 2 });
    const page = await opened('ar');
    const all = textWithoutPopovers(page.box).replace(/GMT|UTC/g, '');
    assert.doesNotMatch(all, /[A-Za-z]/, all.match(/.{20}[A-Za-z]+.{20}/)?.[0]);
    assert.doesNotMatch(all, /[0-9]/);
  });

  for (const [locale, sent, gone, soFar, looking, none] of [
    ['en', '12 transcripts sent to be made into captions again', '3 transcripts could not be found any more', 'So far:', 'Looking for lost transcripts…', 'Nothing needed to be made again'],
    ['ar', 'أُرسل ١٢ نصًا مفرّغًا لصنع ترجماتها النصية من جديد', 'لم يعد ممكنًا العثور على ٣ نصوص مفرّغة', 'حتى الآن:', 'جارٍ البحث عن النصوص المفرّغة المفقودة…', 'لم يكن هناك ما يلزم صنعه من جديد'],
  ] as const) {
    it(`says what became of the lost transcripts, as the Jobs table does (${locale})`, async () => {
      const lost = (id: string, over: Partial<JobSummary>) => job(id, { kind: 'captions.recover-transcripts', item: { kind: 'video', id: 'caption-transcripts', title: null }, channel: null, phase: null, progress: null, state: 'succeeded', ...over });
      const counts = { recovered: 12, gone: 3 };
      const expected: [JobSummary, string[] | null][] = [
        [lost('done', { transcripts: counts }), [sent, gone]],
        [lost('between-looks', { state: 'queued', transcripts: counts }), [soFar, sent, gone]],
        [lost('cancelling', { state: 'cancelling', transcripts: counts }), [soFar, sent, gone]],
        [lost('gave-up', { state: 'dlq', reason: 'gave_up', transcripts: counts }), [sent, gone]],
        [lost('started', { state: 'running', transcripts: null }), [looking]],
        [lost('zero', { transcripts: { recovered: 0, gone: 0 } }), [none]],
        [lost('zero-failed', { state: 'failed', reason: 'timeout', transcripts: { recovered: 0, gone: 0 } }), null],
        [lost('old-result', { transcripts: null }), null],
        // An admin-api from before the counts
        [lost('old-api', {}), null],
        [lost('old-api-running', { state: 'running' }), null],
      ];
      answers['GET list'] = () => ({ asOf: NOW, jobs: expected.map(([j]) => j), nextCursor: null, total: expected.length });
      const page = await opened(locale);
      for (const [{ id }, lines] of expected) {
        const box = page.box.querySelector(`[data-job="${id}"] [data-testid="job-progress"]`);
        assert.deepEqual(box && [...box.children].map((c) => c.textContent), lines, id);
      }
    });
  }

  it('nothing yet, could not be loaded, not allowed', async () => {
    answers['GET summary'] = () => summary({ totals: { succeeded: 0, failed: 0, failureRate: null, oldest: null, spendMicros: 0 } });
    answers['GET list'] = () => ({ asOf: NOW, jobs: [], nextCursor: null, total: 0 });
    let page = await opened();
    assert.match(page.text('jobs-empty')!, /No jobs yet\s*New jobs will appear here automatically\./);
    await unmount();

    answers['GET list'] = () => fail(503, 'jobs_not_ready');
    page = await opened();
    assert.match(page.text('jobs-error')!, /Jobs could not be loaded\. Retry/);
    answers['GET list'] = () => ({ asOf: NOW, jobs: [job('a')], nextCursor: null, total: 1 });
    await page.click(page.q('jobs-error')!.querySelector('button'));
    assertNoElement(page.q('jobs-error'));
    assert.equal(page.text('jobs-list-title'), 'Live jobs (1)');
    await unmount();

    answers['GET summary'] = () => fail(403, 'forbidden');
    page = await opened();
    assert.equal(page.text('jobs-error'), 'Your role may not see these jobs.');
  });

  it('offline: the last reading stays with its time, and nothing can be changed', async () => {
    dom.window.history.replaceState(null, '', '/operations/jobs?pipeline=captions');
    const page = await opened();
    assert.equal((page.q('jobs-retry-all') as HTMLButtonElement).disabled, false);
    Object.defineProperty(dom.window.navigator, 'onLine', { value: false, configurable: true });
    try {
      await React.act(async () => void dom.window.dispatchEvent(new dom.window.Event('offline')));
      assert.equal(page.text('jobs-live'), 'Disconnected');
      assert.match(page.text('jobs-paused')!, /Updates paused\. Showing the last snapshot\. Reconnect/);
      assert.ok(page.q('jobs-as-of'));
      assert.equal(page.box.querySelectorAll('[data-testid="job-row"]').length, 2);
      assert.equal((page.q('jobs-retry-all') as HTMLButtonElement).disabled, true);
      const reads = calls.length;
      await page.click(page.q('jobs-reconnect'));
      assert.equal(calls.length, reads, 'no read without a network');
    } finally {
      Object.defineProperty(dom.window.navigator, 'onLine', { value: true, configurable: true });
    }
    await React.act(async () => void dom.window.dispatchEvent(new dom.window.Event('online')));
    await settle();
    assertNoElement(page.q('jobs-paused'));
    assert.equal(asked('list').length, 2, 'one read at once when it is back');
  });

  it('a failed read keeps the last one; a source that fell behind is named', async () => {
    const page = await opened();
    answers['GET summary'] = () => fail(500, 'internal_error');
    await page.choose('jobs-filter-state', 'failed');
    assert.match(page.text('jobs-paused')!, /Updates paused/);
    assert.equal(page.text('jobs-throughput-value'), '1.2K');
    answers['GET summary'] = () => summary({ sources: [{ name: 'costs', readAt: null, behind: true }] });
    await page.click(page.q('jobs-reconnect'));
    assert.match(page.text('jobs-behind')!, /Not read for a while: costs database\./);
  });

  it('filters live in the address; a count drills down; clear takes them away', async (t) => {
    // The list reports NOW as its server time even when the browser clock runs ahead.
    let browserNow = NOW + 60_000;
    t.mock.method(Date, 'now', () => browserNow);
    const page = await opened();
    await page.click(page.q('jobs-count-captions-failed'));
    assert.equal(dom.window.location.search, '?pipeline=captions&state=failed');
    assert.deepEqual([asked('list').at(-1)!.query.get('pipeline'), asked('list').at(-1)!.query.get('state')], ['captions', 'failed']);
    browserNow += 2_000;
    await page.choose('jobs-filter-hours', '1');
    const from = Number(asked('list').at(-1)!.query.get('from'));
    assert.equal(from, NOW + 2_000 - 3_600_000);
    await page.click(page.q('jobs-filters-clear'));
    assert.equal(dom.window.location.search, '');
    assert.equal(asked('list').at(-1)!.query.get('pipeline'), null);
  });

  it('an earlier link opens the same jobs', async () => {
    dom.window.history.replaceState(null, '', '/operations/jobs?status=failed&targetKind=video&targetId=v9');
    const page = await opened();
    assert.deepEqual(['state', 'targetKind', 'targetId'].map((k) => asked('list')[0]!.query.get(k)), ['failed', 'video', 'v9']);
    assert.ok(page.q('jobs-target-filter'));
    assertNoElement(page.q('jobs-bulk'), 'retry all is about a pipeline, not an item');
  });

  it('show more asks for the next page of the same list', async () => {
    answers['GET list'] = (c) => (c.query.get('cursor') ? { asOf: NOW, jobs: [job('c')], nextCursor: null, total: 3 } : { asOf: NOW, jobs: [job('a'), job('b')], nextCursor: 'next', total: 3 });
    const page = await opened();
    await page.click(page.q('jobs-more'));
    assert.deepEqual([...page.box.querySelectorAll('[data-job]')].map((e) => e.getAttribute('data-job')), ['a', 'b', 'c']);
    assertNoElement(page.q('jobs-more'));
  });

  it('a job: its reason, the current attempt alone, older ones when asked, and back to its row', async () => {
    answers['GET job/b'] = () => detail('b');
    answers['GET job/b/attempts'] = () => ({ attempts: [{ seq: 3, run: 2, attempt: 2, state: 'failed', reason: 'rate_limited', startedAt: NOW, finishedAt: NOW }], nextBefore: null });
    answers['GET job/b/attempts/3/events'] = () => ({ ...detail('b').current!, seq: 3, lines: [{ at: NOW, code: 'failed', phase: null, reason: 'rate_limited', progress: null }] });
    const page = await opened();
    await page.click(page.box.querySelector('[data-job="b"] a'));
    assert.equal(dom.window.location.search, '?job=b');
    assertNoElement(page.q('jobs-list'));
    assert.equal(page.text('job-title'), 'Video b');
    assert.match(page.text('job-reason')!, /Reason\s*It took too long\s*Automatic retries are used up/);
    assert.equal(page.q('job-errors')!.getAttribute('href'), '/errors/e1');
    assert.match(page.text('job-lines')!, /Worker started.*Failed: It took too long/);
    assert.equal(page.box.querySelectorAll('[data-testid="job-lines"]').length, 1);
    assert.equal(asked('job/b/attempts').length, 0);
    const previous = page.q('job-previous') as HTMLDetailsElement;
    previous.open = true;
    await React.act(async () => void previous.dispatchEvent(new dom.window.Event('toggle')));
    await settle();
    assert.match(page.text('job-old-attempt')!, /Attempt 3.*The provider asked us to slow down/);
    await page.click(page.q('job-old-attempt')!.querySelector('button'));
    assert.equal(page.box.querySelectorAll('[data-testid="job-lines"]').length, 2);
    const reads = asked('list').length;
    await page.click(page.q('job-back'));
    await settle();
    assert.equal(dom.window.location.search, '');
    assert.equal(document.activeElement!.closest('[data-job]')?.getAttribute('data-job'), 'b');
    assert.equal(asked('list').length, reads + 1, 'the list was not read while the job was open');
  });

  it('retry names the run it is about and keeps its key when pressed again after a lost answer', async () => {
    answers['GET job/b'] = () => detail('b');
    answers['POST job/b/retry'] = () => fail(503, 'unavailable');
    dom.window.history.replaceState(null, '', '/operations/jobs?job=b');
    const page = await opened();
    await page.click(page.q('job-retry'));
    assert.match(page.text('job-action-error')!, /That did not work/);
    answers['POST job/b/retry'] = () => ({ id: 'c1', jobId: 'b', action: 'retry', state: 'queued', reason: null, createdAt: NOW });
    answers['GET job/b'] = () => detail('b', { actions: { retry: { allowed: false, why: 'pending' }, cancel: { allowed: false, why: 'state' } }, command: { id: 'c1', jobId: 'b', action: 'retry', state: 'queued', reason: null, createdAt: NOW } });
    await page.click(page.q('job-retry'));
    const sent = asked('job/b/retry');
    assert.deepEqual(sent.map((c) => c.body), [{ generation: 2, revision: 9 }, { generation: 2, revision: 9 }]);
    assert.ok(sent[0]!.headers['Idempotency-Key']);
    assert.equal(sent[0]!.headers['Idempotency-Key'], sent[1]!.headers['Idempotency-Key']);
    assert.equal(page.text('job-command'), 'Retry is on its way.');
    assertNoElement(page.q('job-retry'));
    assertNoElement(page.q('job-blocked'));
  });

  it('cancel asks first; a job that always runs to its end says so; a job that is gone says so', async () => {
    const running = { state: 'running' as const, reason: null };
    answers['GET job/b'] = () => detail('b', { ...running, actions: { retry: { allowed: false, why: 'state' }, cancel: { allowed: true, why: null } } });
    answers['POST job/b/cancel'] = () => ({ id: 'c2', jobId: 'b', action: 'cancel', state: 'queued', reason: null, createdAt: NOW });
    dom.window.history.replaceState(null, '', '/operations/jobs?job=b');
    let page = await opened();
    await page.click(page.q('job-cancel'));
    assert.equal(asked('job/b/cancel').length, 0);
    assert.match(page.text('job-cancel-dialog')!, /Cancel this job\?.*Keep job/);
    await page.click(page.q('job-cancel-confirm'));
    assert.equal(asked('job/b/cancel').length, 1);
    await unmount();
    answers['GET job/b'] = () => detail('b', { ...running, actions: { retry: { allowed: false, why: 'state' }, cancel: { allowed: false, why: 'erasure' } } });
    page = await opened();
    assert.equal(page.text('job-blocked'), 'Deletions and channel transfers always run to the end.');
    await unmount();
    answers['GET job/b'] = () => fail(404, 'not_found');
    page = await opened();
    assert.match(page.text('job-error')!, /does not exist, or its 30 days are over/);
  });

  it('retry all failed: off until a pipeline is chosen, then the count and the pipeline before anything runs', async () => {
    answers['POST retry-failed/preview'] = () => ({ id: 'p1', pipeline: 'captions', count: 12, skipped: { dead_letter: 1 }, expiresAt: NOW + 1 });
    answers['POST retry-failed'] = () => ({ id: 'p1', pipeline: 'captions', state: 'done', total: 12, queued: 0, done: 11, rejected: 1, failed: 0 });
    const page = await opened();
    const button = () => page.q('jobs-retry-all') as HTMLButtonElement;
    assert.deepEqual([button().disabled, page.text('jobs-bulk-why')], [true, 'Choose a pipeline first.']);
    await page.choose('jobs-filter-pipeline', 'media');
    assert.deepEqual([button().disabled, page.text('jobs-bulk-why')], [true, 'Retry is off for this pipeline.']);
    await page.choose('jobs-filter-pipeline', 'captions');
    assert.equal(button().disabled, false);
    assertNoElement(page.q('jobs-bulk-why'));
    await page.click(button());
    assert.deepEqual(asked('retry-failed/preview')[0]!.body, { pipeline: 'captions' });
    assert.equal(asked('retry-failed').length, 0);
    assert.match(page.text('jobs-retry-all-dialog')!, /12 failed jobs in Captions & translation go back in the queue\..*1 dead letter stays/);
    await page.click(page.q('jobs-retry-all-confirm'));
    assert.deepEqual(asked('retry-failed')[0]!.body, { previewId: 'p1' });
    assert.equal(page.text('jobs-bulk-status'), 'Captions & translation: 11 retried, 1 not possible, 0 did not get through.');
  });

  it('actions off: read only; the pipelines that have them are a super admin’s to choose', async () => {
    answers['GET actions'] = () => ({ on: false, pipelines: [], canManage: false });
    let page = await opened();
    assertNoElement(page.q('jobs-bulk'));
    assertNoElement(page.q('jobs-action-settings'));
    await unmount();
    answers['GET actions'] = () => ({ on: true, pipelines: ['captions'], canManage: true });
    answers['PUT actions'] = (c) => ({ on: true, pipelines: (c.body as { pipelines: string[] }).pipelines, canManage: true });
    page = await opened('en', true);
    assert.equal((page.q('jobs-actions-save') as HTMLButtonElement).disabled, true);
    await page.click(page.q('jobs-actions-media'));
    await page.click(page.q('jobs-actions-save'));
    assert.deepEqual(asked('actions').at(-1)!.body, { pipelines: ['captions', 'media'] });
  });
});
