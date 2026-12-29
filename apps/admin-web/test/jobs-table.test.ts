/**
 * The Jobs table (components/content/jobs): what each job is about in words, and no "Actions" cell content
 * (so no label over nothing on a phone) when the job has no action left.
 */
import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import type { AdminContentPermission, AdminJob } from '@al-ummah/shared-types';

(globalThis as unknown as { React: unknown }).React = React;

// The server actions, stubbed in the require cache before the component loads
const require = Module.createRequire(__filename);
for (const path of ['../src/lib/api/content']) {
  const id = require.resolve(path);
  const m = new Module(id);
  m.filename = id;
  m.loaded = true;
  m.exports = {};
  require.cache[id] = m;
}

const job = (id: string, over: Partial<AdminJob>): AdminJob => ({
  id, kind: 'images.index-owners', targetKind: 'user', targetId: 'image-owners', status: 'succeeded', params: {}, result: null, actorId: 'system',
  attempts: 1, maxAttempts: 6, lastError: null, createdAt: '2026-12-29T07:00:00.000Z', updatedAt: '2026-12-29T07:05:00.000Z', finishedAt: '2026-12-29T07:05:00.000Z', ...over,
} as AdminJob);

describe('Jobs table', () => {
  let dom: JSDOM;
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLDialogElement', 'Node', 'Event', 'getComputedStyle'])
      Object.defineProperty(globalThis, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());

  async function rows(jobs: AdminJob[], locale: 'en' | 'ar', permissions: AdminContentPermission[] = ['users:manage', 'content:delete']) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { JobsTable } = await import('../src/components/content/jobs');
    const box = document.createElement('div');
    document.body.appendChild(box);
    await React.act(async () =>
      createRoot(box).render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(JobsTable, { jobs, permissions }))),
    );
    return (id: string) => box.querySelector<HTMLElement>(`[data-testid="job-row"][data-job-id="${id}"]`)!;
  }

  for (const [locale, site] of [['en', 'Whole site'], ['ar', 'الموقع كله']] as const) {
    it(`names a job over the whole site in words (${locale})`, async () => {
      const row = await rows([job('site', {}), job('one', { kind: 'user.sync-holds', targetId: 'usr_1' })], locale);
      assert.equal(row('site').querySelector('[data-testid="job-target"]')!.textContent, site);
      assert.ok(!row('site').textContent!.includes('image-owners'));
      assert.match(row('one').textContent!, /usr_1/);
      assert.ok(!row('one').textContent!.includes(site));
    });
  }

  // The lost transcripts job: what it sent to be made again and what is gone, never a number it does not have
  const lost = (id: string, over: Partial<AdminJob>) => job(id, { kind: 'captions.recover-transcripts', targetKind: 'video', targetId: 'caption-transcripts', ...over });
  const waiting = { status: 'queued', finishedAt: null, nextRunAt: '2026-12-29T08:05:00.000Z' } as const;
  const jobs = [
    lost('done', { result: { recovered: 12, gone: 3 } }),
    lost('one', { result: { recovered: 1, gone: 0 } }),
    lost('two', { result: { recovered: 2, gone: 1 } }),
    lost('only-gone', { result: { recovered: 0, gone: 2 } }),
    lost('between-looks', { ...waiting, result: { recovered: 12, gone: 3 } }),
    lost('retrying', { status: 'retrying', finishedAt: null, lastError: 'x', result: { recovered: 4, gone: 1, failed: 2 } }),
    lost('failed', { status: 'failed', lastError: 'x', result: { recovered: 4, gone: 1, failed: 2 } }),
    lost('zero', { result: { recovered: 0, gone: 0 } }),
    lost('zero-waiting', { ...waiting, result: { recovered: 0, gone: 0 } }),
    lost('zero-failed', { status: 'failed', lastError: 'x', result: { recovered: 0, gone: 0, failed: 2 } }),
    lost('started', { status: 'running', finishedAt: null, result: null }),
    lost('old', { result: null }),
    lost('old-shape', { result: { done: true } }),
    job('other', { result: { recovered: 12, gone: 3 } }),
  ];
  const expected = {
    en: {
      done: ['12 transcripts sent to be made into captions again', '3 transcripts could not be found any more'],
      one: ['1 transcript sent to be made into captions again', '0 transcripts could not be found any more'],
      two: ['2 transcripts sent to be made into captions again', '1 transcript could not be found any more'],
      'only-gone': ['0 transcripts sent to be made into captions again', '2 transcripts could not be found any more'],
      'between-looks': ['So far:', '12 transcripts sent to be made into captions again', '3 transcripts could not be found any more'],
      retrying: ['So far:', '4 transcripts sent to be made into captions again', '1 transcript could not be found any more'],
      failed: ['4 transcripts sent to be made into captions again', '1 transcript could not be found any more'],
      zero: ['Nothing needed to be made again'],
      'zero-waiting': ['Looking for lost transcripts…'],
      'zero-failed': null,
      started: ['Looking for lost transcripts…'],
      old: null,
      'old-shape': null,
      other: null,
    },
    ar: {
      done: ['أُرسل ١٢ نصًا مفرّغًا لصنع ترجماتها النصية من جديد', 'لم يعد ممكنًا العثور على ٣ نصوص مفرّغة'],
      one: ['أُرسل نص مفرّغ واحد لصنع ترجمته النصية من جديد', 'لم يتعذّر العثور على أي نص مفرّغ'],
      two: ['أُرسل نصان مفرّغان لصنع ترجمتيهما النصيتين من جديد', 'لم يعد ممكنًا العثور على نص مفرّغ واحد'],
      'only-gone': ['لم يُرسل أي نص مفرّغ لصنع ترجمته النصية من جديد', 'لم يعد ممكنًا العثور على نصين مفرّغين'],
      'between-looks': ['حتى الآن:', 'أُرسل ١٢ نصًا مفرّغًا لصنع ترجماتها النصية من جديد', 'لم يعد ممكنًا العثور على ٣ نصوص مفرّغة'],
      retrying: ['حتى الآن:', 'أُرسلت ٤ نصوص مفرّغة لصنع ترجماتها النصية من جديد', 'لم يعد ممكنًا العثور على نص مفرّغ واحد'],
      failed: ['أُرسلت ٤ نصوص مفرّغة لصنع ترجماتها النصية من جديد', 'لم يعد ممكنًا العثور على نص مفرّغ واحد'],
      zero: ['لم يكن هناك ما يلزم صنعه من جديد'],
      'zero-waiting': ['جارٍ البحث عن النصوص المفرّغة المفقودة…'],
      'zero-failed': null,
      started: ['جارٍ البحث عن النصوص المفرّغة المفقودة…'],
      old: null,
      'old-shape': null,
      other: null,
    },
  } as const;
  for (const locale of ['en', 'ar'] as const) {
    it(`says what became of the lost transcripts (${locale})`, async () => {
      const row = await rows(jobs, locale);
      for (const [id, lines] of Object.entries(expected[locale])) {
        const box = row(id).querySelector('[data-testid="job-progress"]');
        assert.deepEqual(box && [...box.children].map((c) => c.textContent), lines, id);
      }
    });
  }

  it('leaves the actions cell empty when nothing can be done', async () => {
    const row = await rows([job('done', {}), job('failed', { status: 'failed', lastError: 'x' }), job('running', { status: 'running', finishedAt: null })], 'en');
    const cell = (id: string) => row(id).querySelector('td:last-child')!;
    assert.equal(cell('done').childNodes.length, 0);
    assert.ok(cell('failed').querySelector('[data-testid="job-retry"]'));
    assert.ok(cell('running').querySelector('[data-testid="job-cancel"]'));
  });
});
