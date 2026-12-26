/**
 * Operations › Shorts jobs (components/content/shorts-jobs): the range's numbers (runs, success,
 * time, AI cost, minutes, suggestions and their use, failures by reason, exports, allowances), each
 * job's state, reason and last log line in words, Retry only on failed jobs and Cancel only on working
 * ones (both only with creators:manage, Cancel behind a confirm, a second Retry said as "already
 * running"), a job's page with its current attempt's log and the earlier attempts in a dialog, and
 * Arabic digits on the Arabic page.
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AdminShortExtraction, AdminShortsJobDetail, AdminShortsJobsSummary, AdminShortSuggestionRun, ShortsJobLogEntry } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const calls: { retry: string[]; cancel: string[]; log: string[] } = { retry: [], cancel: [], log: [] };
let retryState: 'retried' | 'already_running' = 'retried';

const require = Module.createRequire(__filename);
function stub(path: string, exports: unknown) {
  const id = require.resolve(path);
  const m = new Module(id);
  m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
const line = (over: Partial<ShortsJobLogEntry>): ShortsJobLogEntry => ({ at: '2026-12-12T10:00:00.000Z', round: 1, attempt: null, event: 'created', detail: null, actorId: null, ...over });
stub('../src/lib/api/shorts-jobs', {
  retryShortsJob: async (kind: string, id: string) => (calls.retry.push(`${kind}:${id}`), { ok: true, data: { state: retryState, job: { id } } }),
  cancelShortsJob: async (kind: string, id: string) =>
    id === 'gone' ? { ok: false, status: 503, error: 'queue', code: 'queue_unavailable' } : (calls.cancel.push(`${kind}:${id}`), { ok: true, data: { job: { id } } }),
  getShortsJobLog: async (kind: string, id: string) => (calls.log.push(`${kind}:${id}`), { ok: true, data: { lines: [line({ event: 'created' }), line({ event: 'failed', detail: 'ai_failed', attempt: 3 }), line({ round: 2, event: 'retried', detail: 'admin', actorId: 'admin-7' })] } }),
});

const run = (id: string, over: Partial<AdminShortSuggestionRun> = {}): AdminShortSuggestionRun => ({
  kind: 'suggest',
  id,
  videoId: `vid_${id}`,
  videoTitle: 'Friday khutbah',
  channelId: 'ch_1',
  ownerId: 'owner_1',
  requestedBy: 'owner_1',
  trigger: 'manual',
  status: 'ready',
  error: null,
  model: '@cf/google/gemma-3-12b-it',
  promptVersion: 2,
  round: 1,
  attempt: 1,
  transcriptSource: 'draft',
  transcriptLanguage: 'ar',
  captionJobId: null,
  durationSec: 3600,
  countedMinutes: 60,
  suggestionsMade: 6,
  suggestionsKept: 5,
  suggestionsUsed: 2,
  neuronsUsed: 2000,
  costUsd: 0.022,
  createdAt: '2026-12-12T09:00:00.000Z',
  updatedAt: '2026-12-12T09:02:00.000Z',
  completedAt: '2026-12-12T09:02:00.000Z',
  lastLog: null,
  ...over,
});
const extract = (id: string, over: Partial<AdminShortExtraction> = {}): AdminShortExtraction => ({
  kind: 'extract',
  id,
  sourceVideoId: `vid_${id}`,
  sourceTitle: 'A long video',
  targetVideoId: null,
  channelId: 'ch_1',
  ownerId: 'owner_1',
  createdBy: 'owner_1',
  status: 'queued',
  error: null,
  progress: 0,
  attempts: 1,
  startSec: 65,
  endSec: 125,
  suggestionId: null,
  countedMonth: null,
  createdAt: '2026-12-12T09:00:00.000Z',
  updatedAt: '2026-12-12T09:00:00.000Z',
  finishedAt: null,
  lastLog: null,
  ...over,
});

const RUNS = [
  run('ok', { lastLog: line({ event: 'ready', detail: '6' }) }),
  run('bad', { status: 'failed', error: 'ai_failed', suggestionsMade: null, lastLog: line({ event: 'failed', detail: 'ai_failed', attempt: 3 }) }),
  run('busy', { status: 'analyzing', suggestionsMade: null, lastLog: line({ event: 'attempt_started', attempt: 1 }) }),
  run('stop', { status: 'failed', error: 'cancelled', suggestionsMade: null }),
  run('odd', { status: 'failed', error: 'weird_code', suggestionsMade: null }),
];

const SUMMARY: AdminShortsJobsSummary = {
  range: { from: '2026-12-06', to: '2026-12-12', days: 7 },
  suggest: {
    runs: 1234, ready: 3, failed: 3, active: 1, manual: 6, auto: 1, successRate: 0.5,
    failuresByReason: [{ reason: 'ai_failed', count: 2 }, { reason: 'budget_exhausted', count: 1 }],
    avgSeconds: 125, medianSeconds: 120, minutesAnalysed: 40, suggestionsMade: 12, suggestionsPerRun: 4, suggestionsUsed: 2, usedShare: 0.1667, neurons: 7000, estimatedUsd: 0.077,
  },
  extract: { total: 5, made: 3, failed: 1, active: 1, cancelled: 0, successRate: 0.75, failuresByReason: [{ reason: 'render_failed', count: 1 }], avgSeconds: 60, medianSeconds: 50, fromSuggestions: 2 },
  allowances: {
    month: '2026-12',
    suggest: [{ ownerId: 'owner_1', tierId: 'shorts', unlimited: false, manualMinutes: 30, autoMinutes: 10, manualLimitMinutes: 600, autoLimitMinutes: 120 }],
    extract: [{ ownerId: 'owner_1', tierId: 'shorts', unlimited: false, made: 3, limit: 5 }],
  },
  switches: { shortsSuggest: true, shortsSuggestAuto: false, shortsExtract: true },
  aiSpend: { usd: 0.0123, neurons: 1118, calls: 4 },
};

describe('Shorts jobs view', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'SubmitEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    const proto = dom.window.HTMLDialogElement.prototype as unknown as { showModal(): void; close(): void };
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.retry.length = 0;
    calls.cancel.length = 0;
    calls.log.length = 0;
    routerCalls.length = 0;
    retryState = 'retried';
  });

  async function mount(children: (m: typeof import('../src/components/content/shorts-jobs')) => React.ReactNode, locale: 'en' | 'ar' = 'en') {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const mod = await import('../src/components/content/shorts-jobs');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, children(mod))));
    const q = (id: string, within: ParentNode = container) => within.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-testid="shorts-job-row"][data-job-id="${id}"]`)!;
    const click = (el: HTMLElement) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const submit = (form: HTMLFormElement) => React.act(async () => void form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    return { q, row, click, submit, container, unmount: () => React.act(async () => root.unmount()) };
  }

  it('shows the range\'s numbers with their notes, the failures by reason and this month\'s allowances', async () => {
    const r = await mount((m) => React.createElement(m.ShortsJobsMetrics, { summary: SUMMARY }));
    assert.equal(r.q('shorts-metric-runs-value')!.textContent, '1,234');
    assert.equal(r.q('shorts-metric-success-value')!.textContent, '50%');
    assert.match(r.q('shorts-metric-success')!.textContent!, /3 ready of 6 finished/);
    assert.equal(r.q('shorts-metric-time-value')!.textContent, '2 min');
    // The range's total as Costs › AI spend writes it (cents from a cent up)
    assert.equal(r.q('shorts-metric-ai-value')!.textContent, '$0.01');
    assert.match(r.q('shorts-metric-ai')!.textContent!, /4 calls, 1,118 neurons/);
    // Next to what Costs measured, the runs' own estimate, so a gap between the two is explained, not hidden
    assert.match(r.q('shorts-metric-ai-estimate')!.textContent!, /7,000 neurons, about \$0\.08 at the list price/);
    assert.equal(r.q('shorts-metric-ai-costs')!.getAttribute('href'), '/costs?focus=costs-ai-spend#costs-ai-spend');
    assert.equal(r.q('shorts-metric-minutes-value')!.textContent, '40 min');
    assert.equal(r.q('shorts-metric-used-value')!.textContent, '17%');
    assert.match(r.q('shorts-metric-used')!.textContent!, /2 of 12 suggestions/);
    const reasons = r.q('shorts-suggest-reasons')!;
    assert.deepEqual([...reasons.querySelectorAll('li')].map((li) => li.textContent), [`${en.shortsJobs.reasons.ai_failed}2`, `${en.shortsJobs.reasons.budget_exhausted}1`]);
    assert.equal(r.q('shorts-metric-exports-value')!.textContent, '3');
    assert.match(r.q('shorts-metric-exports')!.textContent!, /2 made from suggestions/);
    assert.doesNotMatch(r.q('shorts-metric-extract-reasons')!.textContent!, /made from suggestions/);
    const allowances = r.q('shorts-allowances-suggest')!;
    assert.match(allowances.textContent!, /30 min of 600 min/);
    assert.match(r.q('shorts-allowances-extract')!.textContent!, /3 of 5/);
    assert.match(r.q('shorts-jobs-allowances')!.textContent!, /December 2026/);
    await r.unmount();
  });

  it('says what is switched off and links to its row on the Features page', async () => {
    const r = await mount((m) => React.createElement(m.ShortsSwitchNotices, { switches: SUMMARY.switches }));
    assert.equal(r.q('shorts-jobs-switch-shortsSuggestAuto')!.getAttribute('href'), '/features?focus=shortsSuggestAuto#shortsSuggestAuto');
    assertNoElement(r.q('shorts-jobs-switch-shortsSuggest'));
    await r.unmount();
    const on = await mount((m) => React.createElement(m.ShortsSwitchNotices, { switches: { shortsSuggest: true, shortsSuggestAuto: true, shortsExtract: true } }));
    assertNoElement(on.q('shorts-jobs-switches-off'));
    await on.unmount();
  });

  it('says each run\'s state, reason and last log line; cancelled reads as Cancelled; an unknown reason keeps its code', async () => {
    const r = await mount((m) => React.createElement(m.ShortsJobsTable, { kind: 'suggest', jobs: RUNS, canManage: true }));
    const status = (id: string) => r.q('shorts-job-status', r.row(id))!.textContent;
    assert.equal(status('ok'), en.shortsJobs.statuses.ready);
    assert.equal(r.q('shorts-log-line', r.row('ok'))!.textContent, `${en.shortsJobs.log.events.ready}: 6 suggestions`);
    assert.equal(status('bad'), en.shortsJobs.statuses.failed);
    assert.equal(r.q('shorts-job-reason', r.row('bad'))!.textContent, en.shortsJobs.reasons.ai_failed);
    // Its last line is the failure the reason already says: not repeated
    assertNoElement(r.q('shorts-log-line', r.row('bad')));
    assert.equal(status('busy'), en.shortsJobs.statuses.running);
    assert.equal(r.q('shorts-job-step', r.row('busy'))!.textContent, en.shortsJobs.steps.analyzing);
    assert.equal(status('stop'), en.shortsJobs.statuses.cancelled);
    assertNoElement(r.q('shorts-job-reason', r.row('stop')));
    assert.equal(r.q('shorts-job-reason', r.row('odd'))!.textContent, 'Other (weird_code)');
    assert.equal(r.q('shorts-job-cost', r.row('ok'))!.textContent, '$0.022');
    assert.equal(r.q('shorts-job-open', r.row('ok'))!.getAttribute('href'), '/operations/shorts-jobs/runs/ok');
    await r.unmount();
  });

  it('Retry only on failed jobs (not cancelled), Cancel only on working ones, both behind creators:manage', async () => {
    const r = await mount((m) => React.createElement(m.ShortsJobsTable, { kind: 'suggest', jobs: RUNS, canManage: true }));
    assert.ok(r.q('shorts-job-retry', r.row('bad')));
    for (const id of ['ok', 'busy', 'stop']) assertNoElement(r.q('shorts-job-retry', r.row(id)), id);
    assert.ok(r.q('shorts-job-cancel', r.row('busy')));
    for (const id of ['ok', 'bad', 'stop']) assertNoElement(r.q('shorts-job-cancel', r.row(id)), id);

    await r.click(r.q('shorts-job-retry', r.row('bad'))!);
    assert.deepEqual(calls.retry, ['suggest:bad']);
    assert.equal(r.q('content-action-message')!.textContent, en.shortsJobs.retried);
    retryState = 'already_running';
    await r.click(r.q('shorts-job-retry', r.row('bad'))!);
    assert.equal(r.q('content-action-message')!.textContent, en.shortsJobs.alreadyRunning);

    await r.click(r.q('shorts-job-cancel', r.row('busy'))!);
    assert.deepEqual(calls.cancel, [], 'nothing before the confirm');
    const dialog = r.q('shorts-job-cancel-dialog')!;
    assert.ok(dialog.hasAttribute('open'));
    assert.match(dialog.textContent!, new RegExp(en.shortsJobs.cancelRunTitle.replace('?', '\\?')));
    await r.submit(dialog.querySelector('form')!);
    assert.deepEqual(calls.cancel, ['suggest:busy']);
    assert.ok(routerCalls.includes('refresh'));
    await r.unmount();

    const reader = await mount((m) => React.createElement(m.ShortsJobsTable, { kind: 'suggest', jobs: RUNS, canManage: false }));
    assert.equal(reader.container.querySelectorAll('[data-testid="shorts-jobs-table"] button:not(.aun-copy)').length, 0, 'only the cells’ Copy buttons');
    await reader.unmount();
  });

  it('an export that could not be queued says so in its own words', async () => {
    const r = await mount((m) => React.createElement(m.ShortsJobsTable, { kind: 'extract', jobs: [extract('gone', { status: 'rendering' })], canManage: true }));
    assert.match(r.row('gone').textContent!, /1:05–2:05/);
    await r.click(r.q('shorts-job-cancel', r.row('gone'))!);
    await r.submit(r.q('shorts-job-cancel-dialog')!.querySelector('form')!);
    assert.equal(r.q('content-action-error')!.textContent, en.content.errors.shorts_queue_unavailable);
    await r.unmount();
  });

  it('a job\'s page shows its facts and the current attempt\'s log; earlier attempts open in a dialog', async () => {
    const detail: AdminShortsJobDetail = {
      job: run('r2', { status: 'failed', error: 'captions_failed', round: 2, attempt: 0, captionJobId: 'cj_1', suggestionsMade: null }),
      // Oldest first, as the API sends it; the page shows it newest first
      log: [line({ round: 2, event: 'retried', detail: 'admin', actorId: 'admin-7' }), line({ round: 2, event: 'waiting_captions', detail: 'cj_1' }), line({ round: 2, event: 'failed', detail: 'captions_failed' })],
      earlierLogLines: 2,
    };
    const r = await mount((m) => React.createElement(m.ShortsJobDetailView, { detail, canManage: true }));
    // Failed before the AI ever ran: no "try 0"
    assert.equal(r.q('shorts-job-round')!.textContent, 'Attempt 2, AI not started');
    assert.equal(r.q('shorts-job-caption-job')!.getAttribute('href'), '/operations/caption-jobs?filter=all');
    assert.match(r.q('shorts-job-minutes')!.textContent!, /60 min/);
    const lines = [...r.q('shorts-job-log')!.querySelectorAll('[data-testid="shorts-log-line"]')].map((l) => l.textContent);
    assert.deepEqual(lines, [`${en.shortsJobs.log.events.failed}: ${en.shortsJobs.reasons.captions_failed}`, `${en.shortsJobs.log.events.waiting_captions}: ${en.shortsJobs.log.captionJob}`, `${en.shortsJobs.log.events.retried}: ${en.shortsJobs.log.byAdmin}`]);
    assert.ok(r.q('shorts-job-retry'));
    assert.equal(r.q('shorts-job-earlier')!.textContent, 'Earlier attempts (2 lines)');
    await r.click(r.q('shorts-job-earlier')!);
    assert.deepEqual(calls.log, ['suggest:r2']);
    const history = r.q('shorts-job-history')!;
    assert.ok(history.hasAttribute('open'));
    assert.equal(history.querySelectorAll('[data-testid="shorts-log-line"]').length, 3);
    await r.unmount();

    const none = await mount((m) => React.createElement(m.ShortsJobDetailView, { detail: { ...detail, earlierLogLines: 0 }, canManage: false }));
    assertNoElement(none.q('shorts-job-earlier'));
    assertNoElement(none.q('shorts-job-retry'));
    await none.unmount();
  });

  it('an export whose cut is ready says Studio finishes it', async () => {
    const detail: AdminShortsJobDetail = { job: extract('x1', { status: 'rendering' }), log: [], earlierLogLines: 0, render: 'ready' };
    const r = await mount((m) => React.createElement(m.ShortsJobDetailView, { detail, canManage: true }));
    assert.equal(r.q('shorts-job-render')!.textContent, en.shortsJobs.renders.ready);
    assert.equal(r.q('shorts-job-handoff')!.textContent, en.shortsJobs.detail.handoff);
    await r.unmount();
  });

  it('the Arabic page writes Arabic digits and the Arabic words', async () => {
    const r = await mount(
      (m) => React.createElement(React.Fragment, null, React.createElement(m.ShortsJobsMetrics, { summary: SUMMARY }), React.createElement(m.ShortsJobsTable, { kind: 'suggest', jobs: RUNS, canManage: true })),
      'ar',
    );
    assert.doesNotMatch(r.q('shorts-metric-runs-value')!.textContent!, /[0-9]/);
    assert.match(r.q('shorts-metric-minutes-value')!.textContent!, /٤٠/);
    assert.equal(r.q('shorts-job-status', r.row('bad'))!.textContent, ar.shortsJobs.statuses.failed);
    const text = r.container.textContent!.replace(/vid_\w+|ch_1|owner_1|@cf\/[\w./-]+|shorts/g, '');
    assert.doesNotMatch(text, /[0-9]/, 'no Latin digits outside ids');
    assert.doesNotMatch(text, /فيديو/);
    await r.unmount();
  });
});
