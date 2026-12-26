/**
 * Admin table cells (owner 2026-12-20): a short value in the cell and the full one on hover and
 * focus; dates as "Jun 15" (the year only when it is not this year) with the full local time and
 * UTC in the tooltip; compound values joined by the shared mark with technical tails only in the
 * tooltip; ids and URLs shortened in the middle; and a Copy button only on a value someone would paste
 * (ids, emails, URLs, keys, versions, error text), which copies the full value and says
 * "Copied" / «نُسخ» in one live region.
 */
import './support/next-navigation-stub';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { compoundValue, isCopyKind, middleEllipsis, shortOf, shortUrl, valueDirection } from '../src/lib/list/cells';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { assertNoElement } from './support/elements';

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
    assert.match(full, /^First seen Jun\s15,\s\d{4}/, 'the phrase is in the tooltip');
    await r.fire(r.q('this-year')!, 'mouseover');
    await r.fire(r.q('this-year')!, 'mouseenter');
    const tip = document.querySelector<HTMLElement>('[data-testid="control-tip-pop"]');
    assert.ok(tip, 'the tooltip is there');
    assert.ok(tip!.textContent!.includes(full), 'the full local time');
    assert.match(tip!.textContent!, /UTC/, 'and the UTC time');
    assertNoElement(r.q('this-year')!.querySelector('button'), 'a date has no copy button');
    assert.equal(r.q('this-year')!.tabIndex, 0, 'so the date itself takes keyboard focus');
    assert.equal(document.getElementById(r.q('this-year')!.getAttribute('aria-describedby')!)!.textContent!.includes(full), true, 'and is described by the full time');
    await r.unmount();
  });

  it('a cell keeps the page direction, so a Latin value in Arabic has its copy button after it', async () => {
    const { CellValue } = await import('../src/components/list/Cell');
    for (const [locale, dir] of [['ar', 'rtl'], ['en', 'ltr']] as const) {
      const r = await mount(locale, React.createElement('bdi', null, React.createElement(CellValue, { value: 'amina@example.org', kind: 'email', testId: 'cell' })));
      assert.equal(r.q('cell')!.getAttribute('dir'), dir);
      await r.unmount();
    }
  });

  it('only a value to paste has a copy button: never a label, a count, a cost or a date', async () => {
    const { CellRich, CellValue } = await import('../src/components/list/Cell');
    assert.deepEqual((['text', 'id', 'url', 'email', 'path', 'key', 'version', 'error'] as const).filter((k) => !isCopyKind(k)), ['text']);
    const r = await mount('en', React.createElement('div', null,
      React.createElement(CellValue, { value: 3, testId: 'count' }),
      React.createElement(CellValue, { value: '$0.0123', testId: 'cost' }),
      React.createElement(CellRich, { value: 'Pending', testId: 'status' } as React.ComponentProps<typeof CellRich>, 'Pending'),
      React.createElement(CellValue, { value: 'amina@example.org', kind: 'email', testId: 'email' }),
      React.createElement(CellValue, { value: 'v2026.12.19.2', kind: 'version', testId: 'version' }),
    ));
    for (const id of ['count', 'cost', 'status']) assertNoElement(r.q(id)!.querySelector('button'), id);
    for (const id of ['email', 'version']) assert.equal(r.q(id)!.querySelector('button')!.getAttribute('aria-label'), `Copy ${r.q(id)!.dataset.full}`, id);
    await r.unmount();
  });

  it('an error shows plain words; its tooltip and its copy carry the message itself', async () => {
    const { CellValue } = await import('../src/components/list/Cell');
    const raw = 'R2 put failed: 503 at part 4';
    const r = await mount('ar', React.createElement(CellValue, { value: raw, kind: 'error', short: 'لم يستجب تخزين الملفات.', testId: 'err', copyTestId: 'err-copy' }));
    const text = r.q('err')!.querySelector('.aun-cell-text')!;
    assert.equal(text.textContent, 'لم يستجب تخزين الملفات.');
    assert.equal(text.getAttribute('dir'), 'rtl', 'the shown words set the direction');
    assert.equal(r.q('err-copy')!.dataset.copyValue, raw);
    assert.ok(document.querySelector('[data-testid="control-tip-pop"]')!.textContent!.includes(raw));
    await r.unmount();
  });

  it('a person in a table gets a copy button for their email, or their id when no email is known', async () => {
    const { PersonName } = await import('../src/components/audit/Named');
    const person = { id: 'usr_8f3a2c71d0e94b41d2aa', label: 'Amina Yusuf', href: '/users/usr_8f3a2c71d0e94b41d2aa' };
    const value = async (props: Record<string, unknown>) => {
      const r = await mount('en', React.createElement(PersonName as unknown as React.FC<Record<string, unknown>>, props));
      const found = r.container.querySelector<HTMLElement>('button.aun-copy')?.dataset.copyValue ?? null;
      await r.unmount();
      return found;
    };
    assert.equal(await value({ person: { ...person, email: 'amina@example.org' }, copy: true, showEmail: false }), 'amina@example.org');
    assert.equal(await value({ person, copy: true }), person.id);
    assert.equal(await value({ person }), null, 'outside a table it stays a name');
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

    const a = await mount('ar', React.createElement(CellValue, { value: 1234567, testId: 'n-cell' }));
    assert.equal(a.q('n-cell')!.querySelector('.aun-cell-text')!.textContent, '١٢٣٤٥٦٧', 'Arabic digits, not grouped');
    await a.unmount();
    const b = await mount('ar', React.createElement(CellValue, { value: id, kind: 'id', copyTestId: 'ar-copy' }));
    await b.fire(b.q('ar-copy')!, 'click');
    await React.act(async () => new Promise((done) => setTimeout(done, 0)));
    assert.equal(document.querySelector('[data-testid="copied-toast"]')!.textContent, ar.list.cell.copied);
    assert.equal(ar.list.cell.copy, 'نسخ');
    assert.equal(ar.list.cell.copied, 'نُسخ');
    await b.unmount();
  });

  it('an empty value shows a dash and has nothing to copy', async () => {
    const { CellValue } = await import('../src/components/list/Cell');
    const r = await mount('en', React.createElement(CellValue, { value: null, testId: 'empty' }));
    assert.equal(r.q('empty')!.textContent, '—');
    assertNoElement(r.q('empty')!.querySelector('button'));
    await r.unmount();
  });
});
