/**
 * Admin table cells (owner 2026-12-20): a short value in the cell and the full one on hover and
 * focus; dates as "Jun 15" (the year only when it is not this year) with the full local time and
 * UTC in the tooltip; compound values joined by the shared mark with technical tails only in the
 * tooltip; ids and URLs shortened in the middle; and a Copy button on every cell that copies the
 * full value and says "Copied" / «نُسخ» in one live region.
 */
import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { compoundValue, middleEllipsis, shortOf, shortUrl, valueDirection } from '../src/lib/list/cells';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';

(globalThis as unknown as { React: unknown }).React = React;

describe('short forms', () => {
  it('joins a compound value with the shared mark and keeps its technical tail for the tooltip', () => {
    const parts = ['Transcription', 'Arabic', 'workers-ai', '@cf/openai/whisper-large-v3-turbo'];
    assert.deepEqual(compoundValue('en', parts), {
      short: 'Transcription · Arabic · workers-ai',
      full: 'Transcription · Arabic · workers-ai · @cf/openai/whisper-large-v3-turbo',
    });
    assert.equal(compoundValue('ar', ['تفريغ', 'العربية', null, '']).short, 'تفريغ، العربية', 'Arabic: «، », and missing parts leave no double mark');
    assert.equal(compoundValue('en', ['https://cdn.example.com/a/b.mp4']).short, 'https://cdn.example.com/a/b.mp4', 'a value that is only a tail still shows');
    assert.doesNotMatch(compoundValue('en', ['Transcription', 'Arabic']).short, /TranscriptionArabic/);
  });

  it('shortens ids, keys and URLs in the middle and leaves words whole', () => {
    assert.equal(middleEllipsis('vid_8f3a2c71d0e94b41d2'), 'vid_8f3a…4b41d2');
    assert.equal(shortOf('id', 'short_id'), 'short_id');
    assert.equal(shortUrl('https://cdn.example.com/videos/2026/12/master.m3u8'), 'cdn.example.com/…/master.m3u8');
    assert.equal(shortOf('text', 'A long title that the cell cuts with its own ellipsis'), 'A long title that the cell cuts with its own ellipsis');
  });
});

describe('value direction', () => {
  it('follows the first letter, so an ellipsis cuts the end of an Arabic value and not its beginning', () => {
    assert.equal(valueDirection('عبد الرحمن الحسيني'), 'rtl');
    assert.equal(valueDirection('٣ – «شرح» Part 2'), 'rtl');
    assert.equal(valueDirection('Friday reminder – تذكير'), 'ltr');
    assert.equal(valueDirection('2026-12-20'), 'ltr');
  });
});

describe('cells as rendered', () => {
  let dom: JSDOM;
  const copied: string[] = [];
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    Object.defineProperty(g, 'navigator', { value: { userAgent: 'node', clipboard: { writeText: async (text: string) => void copied.push(text) } }, configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());

  async function mount(locale: 'en' | 'ar', element: React.ReactElement) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, element)));
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const fire = (el: Element, type: string) => React.act(async () => void el.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true })));
    return { container, q, fire, unmount: () => React.act(async () => root.unmount()) };
  }

  it('a date shows "Jun 15" this year and the year otherwise; its tooltip has the full time and UTC', async () => {
    const { CellTime } = await import('../src/components/list/Cell');
    const year = new Date().getUTCFullYear();
    // Noon UTC: the same calendar day in every zone the test may run in
    const r = await mount('en', React.createElement('div', null,
      React.createElement(CellTime, { value: `${year}-06-15T12:00:00.000Z`, template: en.errorsPage.firstSeenAt, short: true, testId: 'this-year' }),
      React.createElement(CellTime, { value: '2024-06-15T12:00:00.000Z', testId: 'last-year' }),
    ));
    // The shared formatter keeps a date on one line with no-break spaces
    const plain = (s: string | null) => (s ?? '').replace(/[\u00a0\u202f]/g, ' ');
    assert.equal(plain(r.q('this-year')!.querySelector('time')!.textContent), 'Jun 15');
    assert.equal(plain(r.q('last-year')!.querySelector('time')!.textContent), 'Jun 15, 2024');
    const full = r.q('this-year')!.dataset.full!;
    assert.match(full, /^First seen Jun\s15,\s\d{4}/, 'the phrase is in the tooltip and the copy');
    await r.fire(r.q('this-year')!, 'mouseover');
    await r.fire(r.q('this-year')!, 'mouseenter');
    const tip = document.querySelector<HTMLElement>('[data-testid="control-tip-pop"]');
    assert.ok(tip, 'the tooltip is there');
    assert.ok(tip!.textContent!.includes(full), 'the full local time');
    assert.match(tip!.textContent!, /UTC/, 'and the UTC time');
    assert.equal(r.q('this-year')!.querySelector('button')!.getAttribute('aria-label'), `Copy ${full}`, 'the copy button names the full value');
    await r.unmount();
  });

  it('Copy copies the full value, never the short one, and says Copied in a live region (en and ar)', async () => {
    const { CellValue } = await import('../src/components/list/Cell');
    const id = 'vid_8f3a2c71d0e94b41d2aa';
    const r = await mount('en', React.createElement(CellValue, { value: id, kind: 'id', testId: 'id-cell', copyTestId: 'id-copy' }));
    assert.equal(r.q('id-cell')!.querySelector('.aun-cell-text')!.textContent, middleEllipsis(id));
    await r.fire(r.q('id-copy')!, 'click');
    await React.act(async () => new Promise((done) => setTimeout(done, 0)));
    assert.deepEqual(copied, [id]);
    const toast = document.querySelector<HTMLElement>('[data-testid="copied-toast"]')!;
    assert.equal(toast.getAttribute('aria-live'), 'polite');
    assert.equal(toast.textContent, en.list.cell.copied);
    await r.unmount();

    const a = await mount('ar', React.createElement(CellValue, { value: 1234567, testId: 'n-cell', copyTestId: 'n-copy' }));
    assert.equal(a.q('n-cell')!.querySelector('.aun-cell-text')!.textContent, '١٢٣٤٥٦٧', 'Arabic digits, not grouped');
    await a.fire(a.q('n-copy')!, 'click');
    await React.act(async () => new Promise((done) => setTimeout(done, 0)));
    assert.equal(copied.at(-1), '١٢٣٤٥٦٧');
    assert.equal(document.querySelector('[data-testid="copied-toast"]')!.textContent, ar.list.cell.copied);
    assert.equal(ar.list.cell.copy, 'نسخ');
    assert.equal(ar.list.cell.copied, 'نُسخ');
    await a.unmount();
  });

  it('an empty value shows a dash and has nothing to copy', async () => {
    const { CellValue } = await import('../src/components/list/Cell');
    const r = await mount('en', React.createElement(CellValue, { value: null, testId: 'empty' }));
    assert.equal(r.q('empty')!.textContent, '—');
    assert.equal(r.q('empty')!.querySelector('button'), null);
    await r.unmount();
  });
});
