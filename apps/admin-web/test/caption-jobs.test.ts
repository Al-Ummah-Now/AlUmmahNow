/**
 * Operations › Captions jobs (components/content/caption-jobs): each state in words (waiting for
 * budget until the reset, running with its step and progress, failed with why), the cost so far,
 * Retry only on failed jobs and Cancel only on active ones (both only with creators:manage),
 * "Cancel duplicates" behind a confirm, and Arabic digits throughout the Arabic page.
 */
import { routerCalls } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AdminCaptionJob, CaptionJobStatus } from '@al-ummah/shared-types';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

const calls: { cancel: string[]; retry: string[]; duplicates: number } = { cancel: [], retry: [], duplicates: 0 };

// The server actions and the live socket, stubbed in the require cache before the component loads
const require = Module.createRequire(__filename);
function stub(path: string, exports: unknown) {
  const id = require.resolve(path);
  const m = new Module(id);
  m.filename = id;
  m.loaded = true;
  m.exports = exports;
  require.cache[id] = m;
}
stub('../src/lib/api/caption-jobs', {
  cancelCaptionJob: async (id: string) => (calls.cancel.push(id), { ok: true, data: { job: { id, status: 'cancelled' } } }),
  retryCaptionJob: async (id: string) => (calls.retry.push(id), { ok: true, data: { job: { id, status: 'queued' } } }),
  cancelDuplicateCaptionJobs: async () => (calls.duplicates++, { ok: true, data: { cancelled: 12, skipped: 0, remaining: 3 } }),
});

const RESET = '2026-12-06T00:00:00.000Z';
const job = (id: string, status: CaptionJobStatus, over: Partial<AdminCaptionJob> = {}): AdminCaptionJob => ({
  id,
  videoId: `vid_${id}`,
  channelId: 'ch_1',
  subjectId: 'u1',
  requestedBy: 'u1',
  kind: 'translate',
  language: 'en',
  sourceLanguage: 'ar',
  sourceVersion: 1,
  source: 'draft',
  replace: false,
  provider: 'workers-ai',
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
  status,
  progress: null,
  minutesReserved: 3,
  minutesCharged: null,
  waived: false,
  error: null,
  costUsd: 0,
  attempts: 1,
  createdAt: '2026-12-05T08:00:00.000Z',
  updatedAt: '2026-12-05T09:00:00.000Z',
  finishedAt: null,
  videoTitle: 'Friday khutbah',
  ...over,
});
const JOBS = [
  job('q', 'queued'),
  job('w', 'waiting_budget', { progress: { done: 2, total: 9 }, origin: 'import', requestedBy: 'usr_admin', waived: true }),
  job('mine', 'waiting_budget', { kind: 'transcribe', language: 'ar', sourceLanguage: null, origin: 'person', requestedBy: 'usr_owner' }),
  job('auto', 'waiting_budget', { kind: 'transcribe', language: 'ar', sourceLanguage: null, origin: 'auto', requestedBy: 'system:auto-captions', waived: true }),
  job('run', 'waiting_budget', { kind: 'transcribe', language: 'ar', sourceLanguage: null, origin: 'bulk', requestedBy: 'usr_owner' }),
  job('kids', 'waiting_budget', { kind: 'transcribe', language: 'ar', sourceLanguage: null, origin: 'kids_check', requestedBy: 'system:kids-check', waived: true }),
  job('t', 'transcribing', { kind: 'transcribe', language: 'ar', sourceLanguage: null, model: '@cf/openai/whisper-large-v3-turbo', progress: { done: 3, total: 7 }, costUsd: 0.0021 }),
  job('r', 'ready', { costUsd: 0.0123, attempts: 2 }),
  job('f', 'failed', { error: 'translation_failed', videoTitle: null }),
  job('c', 'cancelled'),
];
const VIEW = {
  jobs: JOBS,
  nextCursor: null,
  counts: { waiting_budget: 732, failed: 4 },
  duplicates: 15,
  dailyCapUsd: 3.33,
  monthlyBudgetUsd: 100,
  resetsAt: RESET,
  spentTodayUsd: 3.41,
  chargedTodayUsd: 3.2,
  waitingByKind: [
    { kind: 'transcribe' as const, origin: 'person' as const, count: 1 },
    { kind: 'transcribe' as const, origin: 'bulk' as const, count: 45 },
    { kind: 'transcribe' as const, origin: 'auto' as const, count: 1 },
    { kind: 'transcribe' as const, origin: 'kids_check' as const, count: 6 },
    { kind: 'translate' as const, origin: 'import' as const, count: 730 },
  ],
};
const NAMES = { users: { usr_owner: { id: 'usr_owner', userName: null, name: 'Owner Name', email: 'owner@example.org', found: true }, usr_admin: { id: 'usr_admin', userName: null, name: 'Import Admin', email: null, found: true } }, items: {} };

describe('Captions jobs view', () => {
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
    calls.cancel.length = 0;
    calls.retry.length = 0;
    calls.duplicates = 0;
    routerCalls.length = 0;
  });

  async function mount(canManage: boolean, locale: 'en' | 'ar' = 'en', view: typeof VIEW & { dailyShare?: number | null } = VIEW) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { CaptionJobsSummary, CaptionJobsTable } = await import('../src/components/content/caption-jobs');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () =>
      root.render(
        React.createElement(
          I18nProvider as unknown as React.FC<Record<string, unknown>>,
          { locale, theme: 'dark' },
          React.createElement(CaptionJobsSummary, { view, canManage }),
          React.createElement(CaptionJobsTable, { jobs: JOBS, names: NAMES, resetsAt: RESET, canManage }),
        ),
      ),
    );
    const q = (id: string, root: ParentNode = container) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-testid="caption-job-row"][data-job-id="${id}"]`)!;
    const click = (el: HTMLElement) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const submit = (form: HTMLFormElement) => React.act(async () => void form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    return { q, row, click, submit, container, unmount: () => React.act(async () => root.unmount()) };
  }

  it('says each state in words, with the wait, the step and progress, why it failed, and the cost so far', async () => {
    const r = await mount(true);
    const status = (id: string) => r.q('caption-job-status', r.row(id))!.textContent;
    assert.equal(status('q'), en.captionJobs.statuses.queued);
    assert.equal(status('w'), en.captionJobs.statuses.waiting_budget);
    assert.ok(r.q('caption-job-waiting-until', r.row('w')), 'a waiting job says until when');
    assert.equal(status('t'), en.captionJobs.statuses.running);
    assert.equal(r.q('caption-job-step', r.row('t'))!.textContent, `${en.captionJobs.steps.transcribing} · 3 of 7`);
    assert.equal(status('r'), en.captionJobs.statuses.ready);
    assert.equal(status('f'), en.captionJobs.statuses.failed);
    assert.equal(r.q('caption-job-error', r.row('f'))!.textContent, en.imports.captionErrors.translation_failed);
    assert.equal(status('c'), en.captionJobs.statuses.cancelled);
    // The cost to the cent, as every amount in the captions area; the exact amount is its tooltip
    const cost = r.q('caption-job-cost', r.row('r'))!;
    assert.equal(cost.querySelector('[data-exact]')!.textContent, '$0.01');
    assert.equal(cost.querySelector('[data-exact]')!.getAttribute('data-exact'), '0.0123');
    assert.match(cost.querySelector('[data-testid="tip-pop"]')!.textContent!, /\$0\.0123/);
    assert.equal(r.q('caption-job-video', r.row('f'))!.getAttribute('href'), '/videos/vid_f');
    assert.match(r.q('caption-jobs-spent')!.textContent!, /\$3\.41 of \$3\.33/);
    assert.match(r.q('caption-jobs-waiting')!.textContent!, /732/);
    assert.match(r.q('caption-jobs-duplicates-count')!.textContent!, /15/);
    await r.unmount();
  });

  it('splits the waiting jobs by kind and who started them, says a person’s go first, links the budget settings, and names who started each job', async () => {
    const r = await mount(false);
    const groups = [...r.container.querySelectorAll<HTMLElement>('[data-testid="caption-jobs-waiting-group"]')];
    assert.deepEqual(
      groups.map((g) => g.textContent),
      ['Transcription, one at a time, by people1', 'Transcription, bulk runs, by people45', 'Transcription, automatic1', 'Transcription, for the kids check6', 'Translation, admin import730'],
    );
    const split = r.q('caption-jobs-waiting-split')!;
    assert.ok(split.textContent!.includes('Jobs people start one at a time go first, then bulk runs, with creators taking turns. Automatic and imported jobs, and transcripts for the kids check, go last and use at most 80% of the budget'));
    // The related settings link: the budget section of Captions & translation, its anchor kept through sign-in
    assert.equal(r.q('caption-jobs-budget-settings')!.getAttribute('href'), '/captions-settings?focus=caption-budget#caption-budget');
    // As shown: without the closed tooltips
    const shown = (el: HTMLElement) => {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('[popover]').forEach((tip) => tip.remove());
      return copy.textContent;
    };
    const started = (id: string) => r.q('caption-job-started-by', r.row(id))!;
    assert.equal(shown(started('mine')), 'Started by Owner Name');
    assert.equal(started('mine').querySelector('a')!.getAttribute('href'), '/users/usr_owner');
    assert.equal(shown(started('run')), 'Started by Owner Name in a bulk run');
    assert.equal(shown(started('w')), 'Imported by Import Admin');
    // The shared cell's copy button: the email, else the id; nothing to copy for the automatic captions
    assert.equal(started('mine').querySelector('button')!.getAttribute('aria-label'), 'Copy owner@example.org');
    assert.equal(started('w').querySelector('button')!.getAttribute('aria-label'), 'Copy usr_admin');
    assert.ok(!started('auto').querySelector('button'));
    assert.equal(started('auto').textContent, en.captionJobs.startedAuto);
    assert.ok(!started('auto').querySelector('a'));
    // Why it exists, and the way to the check it is for
    assert.equal(started('kids').textContent, 'For the kids check only. Not published.');
    assert.equal(started('kids').getAttribute('href'), '/moderation/review/kids/vid_kids');
    await r.unmount();
    // Arabic: Arabic digits and the percent sign in Arabic
    const a = await mount(false, 'ar');
    assert.equal(shown(a.q('caption-job-started-by', a.row('run'))!), 'بدأها Owner Name مع عدة مرئيات');
    const arGroups = [...a.container.querySelectorAll<HTMLElement>('[data-testid="caption-jobs-waiting-group"]')].map((g) => g.textContent);
    assert.ok(arGroups[4]!.includes('٧٣٠'), arGroups[4]);
    assert.ok(a.q('caption-jobs-waiting-split')!.textContent!.includes('٨٠'), 'Arabic digits in the share');
    assert.ok(!/[0-9]/.test(a.q('caption-jobs-waiting-split')!.textContent!), 'no ASCII digits');
    await a.unmount();
  });

  it('with no daily limit (Captions & translation › Budget) the header shows the monthly cap and the reset on the first', async () => {
    const r = await mount(false, 'en', { ...VIEW, dailyShare: null, dailyCapUsd: 100 });
    assert.match(r.q('caption-jobs-cap')!.textContent!, new RegExp(en.captionJobs.monthlyCap));
    assert.match(r.q('caption-jobs-cap')!.textContent!, /\$100/);
    assert.ok(r.container.textContent!.includes(en.captionJobs.resetsMonthHelp));
    await r.unmount();
    const daily = await mount(false, 'en', { ...VIEW, dailyShare: 20 });
    assert.ok(daily.container.textContent!.includes('$100.00 a month, divided by 20') || daily.container.textContent!.includes('$100 a month, divided by 20'));
    await daily.unmount();
  });

  it('Retry only on failed jobs, Cancel only on active ones; neither without creators:manage', async () => {
    const r = await mount(true);
    for (const id of ['q', 'w', 'mine', 't']) {
      assert.ok(r.q('caption-job-cancel', r.row(id)), `cancel on ${id}`);
      assert.ok(!r.q('caption-job-retry', r.row(id)), id);
    }
    // Copy buttons only (a value's, or an unknown user's id); no row action on a finished job
    const actions = (root: ParentNode) => [...root.querySelectorAll('button')].filter((b) => !b.matches('.aun-copy') && !b.closest('[data-testid="unknown-user-id"]')).length;
    for (const id of ['r', 'c']) assert.equal(actions(r.row(id)), 0, `no action on ${id}`);
    assert.ok(r.q('caption-job-retry', r.row('f')));
    await r.click(r.q('caption-job-retry', r.row('f'))!);
    assert.deepEqual(calls.retry, ['f']);

    await r.click(r.q('caption-job-cancel', r.row('w'))!);
    const dialog = r.q('caption-job-cancel-dialog')!;
    assert.ok(dialog.hasAttribute('open'));
    await r.submit(dialog.querySelector('form')!);
    assert.deepEqual(calls.cancel, ['w']);
    assert.ok(routerCalls.includes('refresh'));
    await r.unmount();

    const reader = await mount(false);
    assert.equal(actions(reader.q('caption-jobs-table')!), 0);
    assert.ok(!reader.q('caption-jobs-cancel-duplicates'));
    await reader.unmount();
  });

  it('Cancel duplicates asks first, then says how many and how many are left', async () => {
    const r = await mount(true);
    await r.click(r.q('caption-jobs-cancel-duplicates')!);
    assert.equal(calls.duplicates, 0, 'nothing before the confirm');
    await r.submit(r.q('caption-jobs-cancel-duplicates-dialog')!.querySelector('form')!);
    assert.equal(calls.duplicates, 1);
    assert.equal(r.q('content-action-message')!.textContent, 'Duplicate jobs cancelled: 12. Still left: 3. Run it again.');
    await r.unmount();
  });

  it('the Arabic page writes Arabic digits, says مرئي and never فيديو', async () => {
    const r = await mount(true, 'ar');
    // Ids and model names stay as they are (left to right, monospace), as does an id in a closed tooltip
    const clone = r.container.cloneNode(true) as HTMLElement;
    for (const el of clone.querySelectorAll('[dir="ltr"], [popover]')) el.remove();
    assert.doesNotMatch(clone.textContent!, /[0-9]/);
    assert.match(clone.textContent!, /٣ من ٧/);
    assert.equal(r.q('caption-job-status', r.row('w'))!.textContent, ar.captionJobs.statuses.waiting_budget);
    await r.unmount();
    const messages = JSON.stringify(ar.captionJobs) + JSON.stringify(ar.subPages.operations);
    assert.doesNotMatch(messages, /فيديو/);
  });

  it('the page reads the status tabs, keeps every query on a tab, and is an Operations tab open to every admin', () => {
    const page = readFileSync(join(__dirname, '../src/app/(protected)/operations/caption-jobs/page.tsx'), 'utf8');
    assert.match(page, /requireTab\('\/operations', 'caption-jobs'\)/);
    assert.match(page, /ADMIN_CAPTION_JOB_FILTERS\.map/);
    const nav = readFileSync(join(__dirname, '../src/components/shell/nav-model.ts'), 'utf8');
    assert.match(nav, /\{ id: 'caption-jobs', href: '\/operations\/caption-jobs', label: 'subPages\.operations\.captionJobs' \}/);
  });
});
