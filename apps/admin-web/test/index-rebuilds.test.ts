/**
 * Errors page › Index rebuilds (super admins; owner rule 2026-12-09: every job has a manual trigger and live
 * progress): every index is listed whether or not a check flagged it, with its last run, Rebuild behind the
 * in-app confirm, live progress while it runs and a link to its job. A second press gets the run already going.
 * Also the copy (en + ar, Arabic-Indic digits, «مرئي»), the "!" and tooltips, and the page wiring (super admins
 * only, a read failure says so).
 */
import { textWithoutPopovers } from './support/visible-text';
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
import { createTranslator, type MessageKey } from '../src/i18n/translate';
import { INDEX_REBUILD_KINDS, type IndexRebuildKind, type IndexRebuildState } from '../src/lib/api/types';
import type { AdminJob } from '../src/lib/api/content-types';
import { ADMIN_LISTS_PHASES, REBUILD_KIND_ABOUT, REBUILD_KIND_LABEL, flagLabel, isActiveRebuild, rebuildJobsHref, runSummary, startedBy, summaryParams } from '../src/app/(protected)/errors/index-rebuilds-model';
import { assertNoElement, assertSameElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const SRC = join(__dirname, '..', 'src');

function job(over: Partial<AdminJob> & Pick<AdminJob, 'kind' | 'targetKind' | 'targetId'>): AdminJob {
  return {
    id: `job-${over.targetKind}`,
    status: 'succeeded',
    params: {},
    result: null,
    attempts: 1,
    lastError: null,
    actorId: 'admin-1',
    createdAt: '2026-12-09T14:00:00.000Z',
    updatedAt: '2026-12-09T14:01:00.000Z',
    finishedAt: '2026-12-09T14:01:00.000Z',
    ...over,
  } as AdminJob;
}

// The targets api-videos really writes (startAdminListsRebuild, startOwnershipRebuild): admin lists on
// user/admin-list-indexes; ownership on the kind's entity, playlist and stream with their own suffix
const listsJob = (over: Partial<AdminJob> = {}) => job({ kind: 'search.rebuild-admin-lists', targetKind: 'user', targetId: 'admin-list-indexes', ...over });
const OWNERSHIP_TARGET: Record<string, Pick<AdminJob, 'targetKind' | 'targetId'>> = {
  video: { targetKind: 'video', targetId: 'ownership-index' },
  channel: { targetKind: 'channel', targetId: 'ownership-index' },
  profile: { targetKind: 'user', targetId: 'ownership-index' },
  playlist: { targetKind: 'channel', targetId: 'ownership-index:playlist' },
  stream: { targetKind: 'video', targetId: 'ownership-index:stream' },
};
const ownershipJob = (kind: string, over: Partial<AdminJob> = {}) => job({ kind: 'search.rebuild-ownership', ...OWNERSHIP_TARGET[kind], id: `own-${kind}`, ...over });

function state(over: Partial<Record<IndexRebuildKind, Partial<IndexRebuildState>>> = {}): IndexRebuildState[] {
  return INDEX_REBUILD_KINDS.map((kind) => ({ kind, job: null, flagged: false, ...over[kind] }));
}

describe('Index rebuilds: what each row says', () => {
  const t = createTranslator('en');

  it('every kind admin-api accepts has a name and a line about what reads it, in both languages', () => {
    const ta = createTranslator('ar');
    assert.deepEqual([...INDEX_REBUILD_KINDS], ['admin-lists', 'video', 'channel', 'profile', 'playlist', 'stream', 'search:video', 'search:channel', 'search:playlist', 'search:post']);
    for (const kind of INDEX_REBUILD_KINDS) {
      for (const key of [REBUILD_KIND_LABEL[kind], REBUILD_KIND_ABOUT[kind]]) {
        assert.notEqual(t(key), key, `${key} (en)`);
        assert.notEqual(ta(key), key, `${key} (ar)`);
        assert.notEqual(ta(key), t(key), `${key} is translated`);
      }
    }
  });

  it('live progress while it runs, the result once done, nothing while only queued', () => {
    assert.equal(runSummary('playlist', ownershipJob('playlist', { status: 'queued', params: { kind: 'playlist', fresh: true } })), null);
    const running = runSummary('playlist', ownershipJob('playlist', { status: 'running', params: { pages: 2, scanned: 1500 }, result: { pages: 2, scanned: 1500 } }))!;
    assert.equal(t(running.key, running.params), '1,500 items checked in 2 pages so far');
    const done = runSummary('playlist', ownershipJob('playlist', { result: { kind: 'playlist', pages: 1, scanned: 2, queuedRepairs: 0 } }))!;
    assert.equal(t(done.key, done.params), '2 items checked in 1 page');
    assert.equal(runSummary('video', ownershipJob('video', { status: 'failed', lastError: 'x' })), null, 'a failed run shows why, not figures');
  });

  it('the admin list counts: step n of 9 with its phase while it runs, users, posts and videos once done', () => {
    assert.equal(ADMIN_LISTS_PHASES.length, 9);
    const running = runSummary('admin-lists', listsJob({ status: 'running', params: { phase: 'tiers' }, result: { phase: 'tiers', users: 33, posts: 0 } }))!;
    assert.equal(t(running.key, summaryParams(running, (k) => t(k))), `Step 5 of 9: ${en.errorsPage.rebuildsPhaseTiers}. So far 33 people and 0 posts.`);
    const done = runSummary('admin-lists', listsJob({ result: { users: 33, posts: 2, visibleVideos: 8 } }))!;
    assert.equal(t(done.key, done.params), '33 people and 2 posts indexed, 8 visible videos counted');
    const unknown = runSummary('admin-lists', listsJob({ status: 'retrying', params: { phase: 'nonsense' } }))!;
    assert.equal(unknown.params.step, 1, 'an unknown phase reads as the first step');
  });

  it('Arabic: Arabic-Indic digits, «مرئي», never فيديو', () => {
    const ta = createTranslator('ar');
    const done = runSummary('admin-lists', listsJob({ result: { users: 33, posts: 2, visibleVideos: 8 } }))!;
    const text = ta(done.key, done.params);
    assert.match(text, /٣٣/);
    assert.match(text, /مرئيات/);
    assert.doesNotMatch(text, /[0-9]/);
    const running = runSummary('admin-lists', listsJob({ status: 'running', params: { phase: 'posts' }, result: { users: 1200, posts: 3 } }))!;
    const progress = ta(running.key, summaryParams(running, (k) => ta(k)));
    assert.match(progress, /٨/);
    assert.doesNotMatch(progress, /[0-9]/);
    const rebuilds = Object.entries(ar.errorsPage).filter(([k]) => k.startsWith('rebuilds') || k === 'rebuildFor');
    assert.ok(rebuilds.length > 30);
    for (const [k, v] of rebuilds) assert.doesNotMatch(String(v), /فيديو/, k);
    for (const kind of INDEX_REBUILD_KINDS) for (const key of [REBUILD_KIND_LABEL[kind], REBUILD_KIND_ABOUT[kind]]) assert.doesNotMatch(ta(key), /فيديو/, `${key}: «مرئي», never فيديو`);
  });

  it('flags, who started it, and the link to its runs on Operations › Jobs', () => {
    assert.equal(flagLabel('admin-lists'), 'errorsPage.rebuildsFlagNotFilled');
    assert.equal(flagLabel('playlist'), 'errorsPage.rebuildsFlagOutOfSync');
    assert.equal(startedBy({ actorId: 'system' }), 'errorsPage.rebuildsByMaintenance');
    assert.equal(startedBy({ actorId: 'admin-1' }), 'errorsPage.rebuildsByAdmin');
    assert.equal(rebuildJobsHref(ownershipJob('playlist')), '/operations/jobs?status=all&kind=search.rebuild-ownership&targetKind=channel&targetId=ownership-index%3Aplaylist');
    assert.equal(rebuildJobsHref(listsJob()), '/operations/jobs?status=all&kind=search.rebuild-admin-lists&targetKind=user&targetId=admin-list-indexes');
    assert.ok(isActiveRebuild({ status: 'retrying' }) && !isActiveRebuild({ status: 'cancelled' }) && !isActiveRebuild(null));
  });
});

// The server actions the section calls, stubbed in the require cache before it loads
const calls: { start: string[]; reads: number } = { start: [], reads: 0 };
let startAnswer: (kind: string) => unknown = () => ({ ok: true, data: { job: ownershipJob('playlist', { status: 'queued', finishedAt: null }), existing: false } });
let readAnswer: () => unknown = () => ({ ok: true, data: { items: state() } });
const require = Module.createRequire(__filename);
const apiId = require.resolve('../src/lib/api/admin');
const stub = new Module(apiId);
stub.filename = apiId;
stub.loaded = true;
stub.exports = {
  getIndexRebuilds: async () => (calls.reads++, readAnswer()),
  startAnyIndexRebuild: async (kind: string) => (calls.start.push(kind), startAnswer(kind)),
};
require.cache[apiId] = stub;

describe('Index rebuilds section', () => {
  let dom: JSDOM;
  const realFetch = globalThis.fetch;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'SubmitEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
    // No live socket here: the section falls back to asking again on a timer
    g.fetch = async () => new Response('{}', { status: 503 });
    const proto = dom.window.HTMLDialogElement.prototype as unknown as { showModal(): void; close(): void };
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  });
  after(() => {
    (globalThis as Record<string, unknown>).fetch = realFetch;
    dom.window.close();
  });
  beforeEach(() => {
    calls.start.length = 0;
    calls.reads = 0;
    routerCalls.length = 0;
    startAnswer = () => ({ ok: true, data: { job: ownershipJob('playlist', { status: 'queued', finishedAt: null }), existing: false } });
    readAnswer = () => ({ ok: true, data: { items: state() } });
  });

  async function mount(initial: IndexRebuildState[], locale: 'en' | 'ar' = 'en') {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { IndexRebuilds } = await import('../src/app/(protected)/errors/IndexRebuilds');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (items: IndexRebuildState[]) =>
      React.act(async () =>
        root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(IndexRebuilds, { initial: items }))),
      );
    await render(initial);
    const q = (sel: string) => container.querySelector<HTMLElement>(sel);
    const row = (kind: string) => q(`[data-rebuild-kind="${kind}"]`)!;
    const click = (el: HTMLElement) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })));
    const submit = (form: HTMLFormElement, times = 1) =>
      React.act(async () => {
        for (let i = 0; i < times; i++) form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      });
    return { q, row, click, submit, render, container, unmount: () => React.act(async () => root.unmount()) };
  }

  it('lists every index with a Rebuild button, flagged or not', async () => {
    const r = await mount(state({ playlist: { flagged: true }, 'admin-lists': { job: listsJob({ result: { users: 33, posts: 2, visibleVideos: 8 } }) } }));
    for (const kind of INDEX_REBUILD_KINDS) {
      const button = r.q(`[data-testid="index-rebuilds-button-${kind.replace(':', '-')}"]`)!;
      assert.ok(button, kind);
      assert.equal(button.textContent, en.errorsPage.rebuild);
      assert.ok(!(button as HTMLButtonElement).disabled, `${kind} can be rebuilt`);
      assert.ok(button.getAttribute('aria-label')!.startsWith('Rebuild '), 'each button names its index');
    }
    assert.equal(r.q('#errors-index-rebuilds')!.textContent, en.errorsPage.rebuildsTitle);
    // Flagged: the chip with its own tooltip; never run: says so; a past run: status, result and its job
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-flag"]')!.textContent, en.errorsPage.rebuildsFlagOutOfSync);
    assertNoElement(r.row('video').querySelector('[data-testid="index-rebuild-flag"]'));
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-never"]')!.textContent, en.errorsPage.rebuildsNever);
    const lists = r.row('admin-lists');
    assert.equal(lists.querySelector('[data-testid="index-rebuild-result"]')!.textContent, '33 people and 2 posts indexed, 8 visible videos counted');
    assert.match(lists.querySelector('[data-testid="index-rebuild-last"]')!.textContent!, /Last run .*Started by an admin/);
    assert.equal(lists.querySelector('[data-testid="index-rebuild-job-link"]')!.getAttribute('href'), '/operations/jobs?status=all&kind=search.rebuild-admin-lists&targetKind=user&targetId=admin-list-indexes');
    assert.equal(calls.reads, 0, 'nothing running: no polling');
    await r.unmount();
  });

  it('Rebuild asks first in the in-app dialog; Not now starts nothing', async () => {
    const r = await mount(state());
    await r.click(r.q('[data-testid="index-rebuilds-button-playlist"]')!);
    const dialog = r.q('[data-testid="index-rebuilds-confirm-dialog"]')!;
    assert.ok(dialog.hasAttribute('open'));
    assert.match(dialog.textContent!, new RegExp(`Rebuild ${en.errorsPage.indexKindPlaylist}`, 'i'));
    assert.ok(dialog.textContent!.includes(en.errorsPage.rebuildsAboutPlaylist));
    assert.ok(dialog.textContent!.includes(en.errorsPage.rebuildsConfirmRunning));
    // Rebuild is the dialog's main action: filled, after Cancel, like the other admin confirms
    const confirmButton = r.q('[data-testid="index-rebuilds-confirm-confirm"]')!;
    assert.match(confirmButton.className, /\bbg-accent\b/);
    assert.ok(r.q('[data-testid="index-rebuilds-confirm-cancel"]')!.compareDocumentPosition(confirmButton) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    await r.click(r.q('[data-testid="index-rebuilds-confirm-cancel"]')!);
    assert.ok(!dialog.hasAttribute('open'));
    assert.deepEqual(calls.start, []);
    await r.unmount();
  });

  it('confirming starts one run, shows it live until it ends, then refreshes the page', async () => {
    const r = await mount(state());
    await r.click(r.q('[data-testid="index-rebuilds-button-playlist"]')!);
    await r.submit(r.q('[data-testid="index-rebuilds-confirm-dialog"]')!.querySelector('form')!);
    assert.deepEqual(calls.start, ['playlist']);
    const row = r.row('playlist');
    assert.equal(row.dataset.rebuildStatus, 'queued');
    assert.equal(row.querySelector('[data-testid="index-rebuild-message"]')!.textContent, en.errorsPage.rebuildQueued);
    assert.ok((r.q('[data-testid="index-rebuilds-button-playlist"]') as HTMLButtonElement).disabled, 'no second run from this row while it goes');
    // Focus goes to the row's status (the button is disabled now), and the news is in its polite region
    const status = row.querySelector<HTMLElement>('[data-testid="index-rebuild-status"]')!;
    assertSameElement(document.activeElement, status);
    assert.equal(status.getAttribute('role'), 'status');
    assert.ok(status.contains(row.querySelector('[data-testid="index-rebuild-message"]')));

    // The next read finds it running, then done: progress, then the result, then the page refreshes
    readAnswer = () => ({ ok: true, data: { items: state({ playlist: { job: ownershipJob('playlist', { status: 'running', finishedAt: null, params: { pages: 1, scanned: 1000 } }) } }) } });
    await React.act(async () => void (await new Promise((resolve) => setTimeout(resolve, 3200))));
    assert.equal(calls.reads, 1, 'one read per interval while it runs: one timer, not two');
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-progress"]')!.textContent, '1,000 items checked in 1 page so far');
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-progress"]')!.closest('[role]')!.getAttribute('role'), 'status');
    assert.equal(r.row('playlist').querySelectorAll('[role="status"]').length, 1, 'one polite region per row');
    readAnswer = () => ({ ok: true, data: { items: state({ playlist: { job: ownershipJob('playlist', { result: { pages: 1, scanned: 2 } }) } }) } });
    await React.act(async () => void (await new Promise((resolve) => setTimeout(resolve, 3200))));
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-result"]')!.textContent, '2 items checked in 1 page');
    assertNoElement(r.row('playlist').querySelector('[data-testid="index-rebuild-message"]'), '"Rebuild queued" goes once the run ends');
    assert.ok(!(r.q('[data-testid="index-rebuilds-button-playlist"]') as HTMLButtonElement).disabled, 'and it can be rebuilt again');
    assert.equal(calls.reads, 2);
    assert.ok(routerCalls.includes('refresh'), 'the flags and counts above follow');
    await React.act(async () => void (await new Promise((resolve) => setTimeout(resolve, 3200))));
    assert.equal(calls.reads, 2, 'nothing running: no more reads');
    await r.unmount();
  });

  it('while the request is out the button is busy and says so in its visible label', async () => {
    let answer!: (value: unknown) => void;
    startAnswer = () => new Promise((resolve) => (answer = resolve));
    const r = await mount(state());
    await r.click(r.q('[data-testid="index-rebuilds-button-video"]')!);
    await r.submit(r.q('[data-testid="index-rebuilds-confirm-dialog"]')!.querySelector('form')!);
    const button = r.q('[data-testid="index-rebuilds-button-video"]')!;
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.textContent, en.errorsPage.rebuilding);
    assert.equal(button.getAttribute('aria-label'), null, 'the visible label is its name while busy');
    // The regions are there before anything is said in them, so the first message is announced
    assert.equal(r.row('video').querySelectorAll('[role="status"]').length, 1);
    assert.equal(r.row('video').querySelectorAll('[role="alert"]').length, 1);
    await React.act(async () => answer({ ok: true, data: { job: ownershipJob('video', { status: 'queued', finishedAt: null }), existing: false } }));
    assert.equal(button.getAttribute('aria-busy'), null);
    await r.unmount();
  });

  it('a second press while one runs gets that run back and says so', async () => {
    startAnswer = () => ({ ok: true, data: { job: ownershipJob('playlist', { status: 'running', finishedAt: null }), existing: true } });
    const r = await mount(state());
    await r.click(r.q('[data-testid="index-rebuilds-button-playlist"]')!);
    await r.submit(r.q('[data-testid="index-rebuilds-confirm-dialog"]')!.querySelector('form')!, 2);
    assert.deepEqual(calls.start, ['playlist'], 'one request per confirm');
    assert.equal(r.row('playlist').querySelector('[data-testid="index-rebuild-message"]')!.textContent, en.errorsPage.rebuildRunning);
    await r.unmount();
  });

  it('a refused or failed request says so on its row; a failed run says why', async () => {
    startAnswer = () => ({ ok: false, status: 403, error: 'Super admins only' });
    const r = await mount(state({ video: { job: ownershipJob('video', { status: 'failed', lastError: 'Another video index pass is running' }) } }));
    await r.click(r.q('[data-testid="index-rebuilds-button-stream"]')!);
    await r.submit(r.q('[data-testid="index-rebuilds-confirm-dialog"]')!.querySelector('form')!);
    const message = r.row('stream').querySelector('[data-testid="index-rebuild-message"]')!;
    assert.equal(message.textContent, en.errorsPage.rebuildFailed);
    assert.equal(message.closest('[role]')!.getAttribute('role'), 'alert');
    assertSameElement(document.activeElement, r.row('stream').querySelector('[data-testid="index-rebuild-alert"]'), 'focus goes to the row\'s alert');
    assert.ok(r.row('video').querySelector('[data-testid="index-rebuild-error"]')!.textContent!.startsWith(en.errorsPage.rebuildsFailedWhy.split('{')[0]));
    // The chip names the state; Rebuild beside it is the action (a chip must not read like a button)
    assert.equal(r.row('video').querySelector('[data-testid="job-status"]')!.textContent, en.jobs.statuses.failed);
    await r.unmount();
  });

  it('who started it, by name; "an admin" only when the account is gone', async () => {
    const asked: string[] = [];
    (globalThis as Record<string, unknown>).fetch = async (url: string) => {
      if (!String(url).startsWith('/api/names')) return new Response('{}', { status: 503 });
      asked.push(String(url));
      const users = {
        'admin-7': { id: 'admin-7', found: true, name: 'Yusuf Rahman', userName: null, email: 'yusuf@example.test' },
        'admin-gone': { id: 'admin-gone', found: false, name: null, userName: null, email: null },
      };
      return new Response(JSON.stringify({ result: { users, items: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const r = await mount(state({ video: { job: ownershipJob('video', { actorId: 'admin-7' }) }, channel: { job: ownershipJob('channel', { actorId: 'admin-gone' }) }, profile: { job: ownershipJob('profile', { actorId: 'system' }) } }));
      await React.act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
      assert.equal(asked.length, 1, 'one names request for the page');
      const actor = (kind: string) => r.row(kind).querySelector('[data-testid="index-rebuild-actor"]')!;
      assert.equal(textWithoutPopovers(actor('video')), 'Started by Yusuf Rahman');
      assert.equal(actor('video').querySelector('a')!.getAttribute('href'), '/users/admin-7', 'the name links to the user');
      assert.ok(!actor('video').textContent!.includes('@'), 'no email beside a known name');
      assert.equal(actor('channel').textContent, en.errorsPage.rebuildsByAdmin);
      assert.equal(actor('profile').textContent, en.errorsPage.rebuildsByMaintenance);
      await r.unmount();
    } finally {
      (globalThis as Record<string, unknown>).fetch = async () => new Response('{}', { status: 503 });
    }
  });

  it('Arabic: right-to-left copy, Arabic-Indic digits, started by the weekly maintenance', async () => {
    const r = await mount(state({ 'admin-lists': { flagged: true, job: listsJob({ status: 'running', finishedAt: null, actorId: 'system', params: { phase: 'posts' }, result: { users: 1200, posts: 4 } }) } }), 'ar');
    const row = r.row('admin-lists');
    assert.equal(row.querySelector('[data-testid="index-rebuild-flag"]')!.textContent, ar.errorsPage.rebuildsFlagNotFilled);
    const progress = row.querySelector('[data-testid="index-rebuild-progress"]')!.textContent!;
    assert.match(progress, /٨/);
    assert.match(progress, /١٢٠٠/, 'Arabic numbers are never grouped: «١٢٠٠», not «١٬٢٠٠»');
    assert.doesNotMatch(progress, /[٬,]/);
    assert.doesNotMatch(progress, /[0-9]/);
    assert.ok(row.textContent!.includes(ar.errorsPage.rebuildsByMaintenance));
    assert.equal(r.q('[data-testid="index-rebuilds-button-admin-lists"]')!.textContent, ar.errorsPage.rebuild);
    await r.unmount();
  });
});

describe('Index rebuilds on the Errors page', () => {
  const sections = readFileSync(join(SRC, 'app/(protected)/errors/FailuresSections.tsx'), 'utf8');

  it('loads and shows the section for super admins only; a read failure says so', () => {
    assert.match(sections, /const canRebuild = isSuperAdmin\(role\)/);
    assert.match(sections, /canRebuild\s*\?\s*loadErrorsSection\('index rebuilds', async \(\) => \{\s*const result = await getIndexRebuilds\(\)/);
    assert.match(sections, /indexRebuilds === null && <SectionLoadError testId="errors-index-rebuilds-error"/);
    assert.match(sections, /!!indexRebuilds\?\.length && <IndexRebuilds initial=\{indexRebuilds\} \/>/);
  });

  it('the section copy exists in English and Arabic', () => {
    const key: MessageKey = 'errorsPage.rebuildsTitle';
    assert.notEqual(createTranslator('ar')(key), createTranslator('en')(key));
  });
});
