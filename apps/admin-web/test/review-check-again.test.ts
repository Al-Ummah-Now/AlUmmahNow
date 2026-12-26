/**
 * "Run failed checks again" (docs/specs/VIDEO-REVIEW.md §7): counts first and asks, sends what was counted a few at a
 * time, and says for each check that did not start why, in both languages; on a review's page it is about that one.
 */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import en from '../src/i18n/messages/en';
import ar from '../src/i18n/messages/ar';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;

const row = (id: string, title: string | null = `Title ${id}`) => ({ id, subject_id: `v-${id}`, title });
const list = (stopped: string[], failed: string[], more = false) => ({ ok: true, data: { runMax: 2, stopped: { items: stopped.map((id) => row(id)), more }, failed: { items: failed.map((id) => row(id)), more: false } } });
let found: unknown;
let counted = 0;
const sent: string[][] = [];
let answer: (ids: string[]) => unknown;
const all = (ids: string[]) => ({ ok: true, data: { queued: ids.length, results: ids.map((id) => ({ id, queued: true })) } });
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), {
  getChecksToRunAgain: async () => (counted++, found),
  runChecksAgain: async (ids: string[]) => (sent.push(ids), answer(ids)),
});

describe('Run failed checks again', () => {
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
    counted = 0;
    sent.length = 0;
    routerCalls.length = 0;
    document.body.innerHTML = '';
    answer = all;
  });

  async function mount(locale: 'en' | 'ar' = 'en', props: object = {}) {
    const { createRoot } = await import('react-dom/client');
    const { I18nProvider } = await import('../src/i18n/I18nProvider');
    const { CheckAgain } = await import('../src/app/(protected)/moderation/review/CheckAgain');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(CheckAgain, props))));
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const press = (id: string) => React.act(async () => q(id)!.click());
    const confirm = () => React.act(async () => void q('review-check-again-dialog')!.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })));
    return { q, press, confirm, text: (id: string) => q(id)?.textContent ?? '' };
  }

  it('nothing to do: says so, and asks nothing', async () => {
    found = list([], []);
    const r = await mount();
    assert.equal(counted, 0, 'opening the page counts nothing');
    await r.press('review-check-again-button');
    assert.equal(r.text('review-check-again-status'), en.review.checkAgain.none);
    assertNoElement(r.q('review-check-again-dialog'));
  });

  it('asks with the count, then sends what was counted in parts and says what did not start', async () => {
    found = list(['a', 'b'], ['c'], true);
    answer = (ids) => ({ ok: true, data: { queued: ids.filter((id) => id !== 'b').length, results: ids.map((id) => (id === 'b' ? { id, queued: false, why: 'still_going' } : { id, queued: true })) } });
    const r = await mount();
    await r.press('review-check-again-button');
    const asked = r.text('review-check-again-dialog');
    for (const part of ['2 checks stopped before they finished.', '1 check failed, and a person was asked instead.', en.review.checkAgain.more, 'Run 3 checks']) assert.ok(asked.includes(part), `${part}: ${asked}`);
    assert.equal(sent.length, 0);
    await r.confirm();
    assert.deepEqual(sent, [['a', 'b'], ['c']]);
    assert.equal(r.text('review-check-again-status'), '2 checks have started.');
    const refused = r.text('review-check-again-refused');
    assert.ok(refused.includes('Title b') && refused.includes(en.review.checkAgain.why.still_going), refused);
    assert.ok(routerCalls.includes('refresh'));
  });

  it('a part that fails: what started before it is still told', async () => {
    found = list(['a', 'b', 'c'], []);
    answer = (ids) => (ids.includes('c') ? { ok: false, status: 502, error: 'down' } : all(ids));
    const r = await mount();
    await r.press('review-check-again-button');
    await r.confirm();
    assert.equal(r.text('review-check-again-status'), '2 checks have started.');
    assert.ok(r.q('review-check-again-error'));
  });

  it('Arabic: its own words, digits and plural forms', async () => {
    found = list(['a', 'b', 'c'], ['d', 'e']);
    const r = await mount('ar');
    await r.press('review-check-again-button');
    const asked = r.text('review-check-again-dialog');
    for (const part of ['٣ فحوص توقفت', 'فحصان تعذّرا', 'إعادة ٥ فحوص']) assert.ok(asked.includes(part), `${part}: ${asked}`);
    await r.confirm();
    assert.equal(r.text('review-check-again-status'), 'بدأت ٥ فحوص.');
  });

  it('while it sends, the button says what is happening', async () => {
    for (const [locale, props, words] of [
      ['en', {}, ['Starting checks: 0 of 3', 'Starting checks: 2 of 3']],
      ['ar', {}, ['جارٍ بدء الفحوص: ٠ من ٣', 'جارٍ بدء الفحوص: ٢ من ٣']],
      ['en', { review: { id: 'r9' } }, ['Starting the check…']],
    ] as const) {
      found = list(['a', 'b', 'c'], []);
      const waiting: Array<() => void> = [];
      answer = (ids) => new Promise((resolve) => waiting.push(() => resolve(all(ids))));
      document.body.innerHTML = '';
      const r = await mount(locale, props);
      await r.press('review-check-again-button');
      await r.confirm();
      for (const [i, text] of words.entries()) {
        assert.equal(r.text('review-check-again-button'), text);
        await React.act(async () => waiting[i]());
      }
      assert.equal(r.text('review-check-again-button'), (locale === 'ar' ? ar : en).review.checkAgain['review' in props ? 'one' : 'button']);
    }
  });

  it('results of an older version are apart, with about what they cost, and say that the videos stay as they are', async () => {
    const both = list(['a'], ['b']);
    found = { ...both, data: { ...both.data, older: { items: ['o1', 'o2', 'o3'].map((id) => row(id)), more: true, estimates: { o1: 0.06, o2: 0.1, o3: 0.084 } } } };
    answer = (ids) => ({ ok: true, data: { queued: ids.filter((id) => id !== 'o2').length, results: ids.map((id) => (id === 'o2' ? { id, queued: false, why: 'media_gone' } : { id, queued: true })) } });
    const r = await mount('en', { older: true });
    await r.press('review-check-older-button');
    const asked = r.text('review-check-older-dialog');
    for (const part of ['3 recorded results are from an older version.', 'about $0.24', en.review.checkAgain.older.body, en.review.checkAgain.more, 'Run 3 checks']) assert.ok(asked.includes(part), `${part}: ${asked}`);
    assert.ok(!asked.includes('stopped before') && !asked.includes('failed'));
    assert.equal(sent.length, 0);
    await r.press('review-check-older-confirm');
    assert.deepEqual(sent, [['o1', 'o2'], ['o3']]);
    assert.ok(r.text('review-check-older-refused').includes(en.review.checkAgain.why.media_gone));
  });

  it('the failed ones do not take the older ones with them', async () => {
    const both = list(['a'], []);
    found = { ...both, data: { ...both.data, older: { items: [row('o1')], more: true, estimates: { o1: 0.06 } } } };
    const r = await mount();
    await r.press('review-check-again-button');
    assert.ok(!r.text('review-check-again-dialog').includes(en.review.checkAgain.more));
    await r.confirm();
    assert.deepEqual(sent, [['a']]);
  });

  it('older results: none left, an older admin-api, and a check that no longer only records', async () => {
    const both = list(['a'], []);
    for (const [older, line] of [[{ items: [], more: false, estimates: {} }, ar.review.checkAgain.older.none], [undefined, ar.review.checkAgain.older.notYet]] as const) {
      found = { ...both, data: { ...both.data, older } };
      document.body.innerHTML = '';
      const r = await mount('ar', { older: true });
      await r.press('review-check-older-button');
      assert.equal(r.text('review-check-older-status'), line);
      assert.equal(r.q('review-check-older-dialog'), null);
    }
    found = { ...both, data: { ...both.data, older: { items: [row('o1')], more: false, estimates: { o1: 0.002 } } } };
    answer = (ids) => ({ ok: true, data: { queued: 0, results: [{ id: ids[0], queued: false, why: 'review_off' }] } });
    document.body.innerHTML = '';
    const r = await mount('en', { older: true });
    await r.press('review-check-older-button');
    assert.ok(r.text('review-check-older-dialog').includes('about $0.002'));
    await r.press('review-check-older-confirm');
    assert.ok(r.text('review-check-older-refused').includes(en.review.checkAgain.why.older_off));
  });

  it('on a review’s own page: that one review, without counting', async () => {
    answer = (ids) => ({ ok: true, data: { queued: 0, results: [{ id: ids[0], queued: false, why: 'decided' }] } });
    const r = await mount('ar', { review: { id: 'r9' } });
    await r.press('review-check-again-button');
    assert.ok(r.text('review-check-again-dialog').includes(ar.review.checkAgain.oneTitle));
    await r.confirm();
    assert.equal(counted, 0);
    assert.deepEqual(sent, [['r9']]);
    assert.equal(r.text('review-check-again-status'), ar.review.checkAgain.why.decided);
  });
});
