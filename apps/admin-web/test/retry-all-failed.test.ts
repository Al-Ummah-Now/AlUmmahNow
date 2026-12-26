/**
 * "Retry all failed" on the Jobs page's Failed view (components/content/RetryAllFailed): hidden when nothing failed,
 * the confirm says how many (for the page's filters, from admin-api), one run per confirm however often it is sent,
 * then the progress line and a list refresh. Also the page wiring: filters kept across the tabs, the button only on
 * the Failed view.
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

type Filter = { kind?: string; targetKind?: string; targetId?: string };
const calls: { count: Filter[]; start: { requestId: string; filter: Filter }[]; progress: string[] } = { count: [], start: [], progress: [] };
let countAnswer: { ok: true; data: { count: number } } | { ok: false; status: number; error: string } = { ok: true, data: { count: 7 } };
const bulk = { id: 'retry-failed_req', kind: 'jobs.retry-failed', status: 'queued' };
let progressAnswer = { job: { ...bulk, status: 'succeeded' }, queued: 7, succeeded: 5, failed: 2, pending: 0 };

// The server actions the component calls, stubbed in the require cache before it loads
const require = Module.createRequire(__filename);
const apiId = require.resolve('../src/lib/api/content');
const stub = new Module(apiId);
stub.filename = apiId;
stub.loaded = true;
stub.exports = {
  countRetryableFailed: async (filter: Filter) => (calls.count.push(filter), countAnswer),
  startRetryFailed: async (requestId: string, filter: Filter) => (calls.start.push({ requestId, filter }), { ok: true, data: bulk }),
  getRetryFailedProgress: async (id: string) => (calls.progress.push(id), { ok: true, data: progressAnswer }),
};
require.cache[apiId] = stub;

describe('Retry all failed', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'SubmitEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    // jsdom has <dialog> without the modal API
    const proto = dom.window.HTMLDialogElement.prototype as unknown as { showModal(): void; close(): void };
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.count.length = 0;
    calls.start.length = 0;
    calls.progress.length = 0;
    routerCalls.length = 0;
    countAnswer = { ok: true, data: { count: 7 } };
    progressAnswer = { job: { ...bulk, status: 'succeeded' }, queued: 7, succeeded: 5, failed: 2, pending: 0 };
  });

  async function mount(props: { filter?: Filter; failedShown?: number }, locale: 'en' | 'ar' = 'en') {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { RetryAllFailed } = await import('../src/components/content/RetryAllFailed');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () =>
      root.render(
        React.createElement(
          I18nProvider as unknown as React.FC<Record<string, unknown>>,
          { locale, theme: 'dark' },
          React.createElement(RetryAllFailed, { filter: props.filter ?? {}, failedShown: props.failedShown ?? 3 }),
        ),
      ),
    );
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const click = (el: HTMLElement) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const submit = (form: HTMLFormElement, times = 1) =>
      React.act(async () => {
        for (let i = 0; i < times; i++) form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
    return { q, click, submit, container, unmount: () => React.act(async () => root.unmount()) };
  }

  it('is not shown when nothing failed', async () => {
    const r = await mount({ failedShown: 0 });
    assertNoElement(r.q('jobs-retry-all-button'));
    assert.equal(r.container.textContent, '');
    await r.unmount();
  });

  it('asks with the count for the page\'s filters, and Not now starts nothing', async () => {
    const r = await mount({ filter: { kind: 'video.purge' } });
    assert.equal(r.q('jobs-retry-all-button')!.textContent, en.jobs.retryAll.button);
    await r.click(r.q('jobs-retry-all-button')!);
    assert.deepEqual(calls.count, [{ kind: 'video.purge' }]);
    const dialog = r.q('jobs-retry-all-dialog')!;
    assert.ok(dialog.hasAttribute('open'));
    assert.match(dialog.textContent!, /7 failed jobs go back in the queue/);
    assert.ok(dialog.textContent!.includes(en.jobs.retryAll.filtered), 'says it keeps to the filters');
    assert.equal(r.q('jobs-retry-all-confirm')!.textContent, 'Retry 7 jobs');
    await r.click(r.q('jobs-retry-all-cancel')!);
    assert.ok(!dialog.hasAttribute('open'));
    assert.equal(calls.start.length, 0);
    await r.unmount();
  });

  it('a double confirm starts one run, then shows its progress and refreshes the list', async () => {
    const r = await mount({});
    await r.click(r.q('jobs-retry-all-button')!);
    const form = r.q('jobs-retry-all-dialog')!.querySelector('form')!;
    await r.submit(form, 2);
    assert.equal(calls.start.length, 1, 'one run');
    assert.match(calls.start[0].requestId, /^[A-Za-z0-9-]{8,64}$/);
    assert.deepEqual(calls.progress, [bulk.id]);
    assert.equal(r.q('jobs-retry-all-progress')!.textContent, 'Finished. Queued again: 7 • done: 5 • failed again: 2');
    assert.ok(routerCalls.includes('refresh'), 'the list refreshes as jobs move');
    await r.unmount();
  });

  it('a new confirm gets a new request id', async () => {
    const r = await mount({});
    await r.click(r.q('jobs-retry-all-button')!);
    await r.submit(r.q('jobs-retry-all-dialog')!.querySelector('form')!);
    await r.click(r.q('jobs-retry-all-button')!);
    await r.submit(r.q('jobs-retry-all-dialog')!.querySelector('form')!);
    assert.equal(calls.start.length, 2);
    assert.notEqual(calls.start[0].requestId, calls.start[1].requestId);
    await r.unmount();
  });

  it('says so when there is nothing it may retry, or the count fails', async () => {
    countAnswer = { ok: true, data: { count: 0 } };
    const r = await mount({});
    await r.click(r.q('jobs-retry-all-button')!);
    assert.ok(!r.q('jobs-retry-all-dialog')!.hasAttribute('open'));
    assert.equal(r.q('jobs-retry-all-message')!.textContent, en.jobs.retryAll.none);
    countAnswer = { ok: false, status: 500, error: 'down' };
    await r.click(r.q('jobs-retry-all-button')!);
    assert.equal(r.q('jobs-retry-all-message')!.textContent, en.jobs.retryAll.countFailed);
    assert.equal(r.q('jobs-retry-all-message')!.getAttribute('role'), 'alert');
    await r.unmount();
  });

  it('in Arabic: the owner\'s words, and Arabic digits in the count', async () => {
    const r = await mount({}, 'ar');
    assert.equal(r.q('jobs-retry-all-button')!.textContent, 'أعد محاولة كل المهام الفاشلة');
    await r.click(r.q('jobs-retry-all-button')!);
    assert.match(r.q('jobs-retry-all-confirm')!.textContent!, /٧/);
    assert.doesNotMatch(r.q('jobs-retry-all-dialog')!.textContent!, /فيديو/);
    await r.unmount();
  });

  it('every string has an Arabic twin', () => {
    assert.deepEqual(Object.keys(ar.jobs.retryAll).sort(), Object.keys(en.jobs.retryAll).sort());
  });
});

describe('the Jobs page wiring', () => {
  const page = readFileSync(join(__dirname, '../src/app/(protected)/operations/jobs/page.tsx'), 'utf8');
  it('shows Retry all only on the Failed view, with the page\'s filters', () => {
    assert.match(page, /status === 'failed' && jobs && params\.kind !== 'jobs\.retry-failed' && <RetryAllFailed filter=\{filter\}/);
  });
  it('lists and tabs keep the kind and item filters', () => {
    assert.match(page, /listJobsPage\(\{ status, \.\.\.filter, cursor, limit: pageSize \}\)/);
    assert.match(page, /href: tabHref\(f\.status \?\? 'all'\)/);
  });
});
