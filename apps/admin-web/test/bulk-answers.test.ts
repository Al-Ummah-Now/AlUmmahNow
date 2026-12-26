/** Several rows answered at once on Videos in review and AI moderation: the boxes, the bar, Undo, and what is left out. */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { JSDOM } from 'jsdom';
import * as React from 'react';
import { UndoToastProvider } from '../src/components/undo/UndoToast';
import en from '../src/i18n/messages/en';
import { mount, openDom } from './support/dom';
import { assertNoElement } from './support/elements';

(globalThis as unknown as { React: unknown }).React = React;
type Reply = { ok: boolean; status?: number; error?: string; data?: unknown };
const calls: unknown[][] = [];
let reply: (name: string, args: unknown[]) => Reply;
const record = (name: string) => async (...args: unknown[]) => (calls.push([name, ...args]), reply(name, args));
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), { answerReviews: record('answerReviews') });
stubModule(require.resolve('../src/lib/api/admin'), { answerAiSignals: record('answerAiSignals') });
const { AllBox, BulkAnswers, RowAnswers, RowBox } = require('../src/components/moderation/BulkAnswers') as typeof import('../src/components/moderation/BulkAnswers');

const h = React.createElement;
const counts = (wrong: number) => ({ right: 0, wrong, open: 0 });

describe('several rows at once', () => {
  let dom: JSDOM;
  let m: Awaited<ReturnType<typeof mount>>;
  before(() => {
    dom = openDom();
    (globalThis as unknown as { CSS: unknown }).CSS = { escape: (s: string) => s };
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.length = 0;
    routerCalls.length = 0;
  });
  afterEach(() => m.unmount());

  const show = async (kind: 'review' | 'ai', ids = ['a', 'b', 'c'], locale: 'en' | 'ar' = 'en') => {
    const rows = ids.map((id) => h('li', { key: id, 'data-row-id': id }, h(RowBox, { id, label: `Title ${id}` }), h('a', { href: `/${id}`, 'data-row-primary': true }, id), h(RowAnswers, { id })));
    m = await mount(h(UndoToastProvider as unknown as React.FC<Record<string, unknown>>, {}, h(BulkAnswers, { kind, ids, children: h('ul', {}, h(AllBox, { key: 'all' }), ...rows) } as React.ComponentProps<typeof BulkAnswers>)), locale);
  };
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>('[data-testid="bulk-row"]')];
  const press = (el: HTMLElement) => React.act(async () => el.click());
  const key = (k: string) => React.act(async () => void document.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })));
  const bar = () => m.q('bulk-answers')!;

  it('the bar shows the number selected; select all takes the page, and clear lets go', async () => {
    await show('review');
    assert.equal(bar().hidden, true);
    await press(boxes()[1]!);
    assert.deepEqual([bar().hidden, bar().dataset.count, m.q<HTMLInputElement>('bulk-all')!.indeterminate], [false, '1', true]);
    await m.click('bulk-all-named');
    assert.equal(bar().dataset.count, '3');
    assert.ok(boxes().every((b) => b.checked) && m.q<HTMLInputElement>('bulk-all')!.checked);
    await m.click('bulk-answers-clear');
    assert.equal(bar().hidden, true);
  });

  it('j and x select from the keyboard', async () => {
    await show('ai');
    await key('j');
    await key('j');
    await key('x');
    assert.deepEqual(boxes().map((b) => b.checked), [false, true, false]);
  });

  it('on reviews: every open flag is answered, what was left out is said with why, and Undo sends back exactly what was answered', async () => {
    reply = (_n, [, answer]) => ({ ok: true, data: { reviews: [{ id: 'a', findings: ['f1', 'f2'], answers: answer ? counts(2) : { right: 0, wrong: 0, open: 2 } }], skipped: answer ? [{ id: 'b', reason: 'senior_only' }, { id: 'c', reason: 'nothing_open' }] : [] } });
    await show('review');
    await m.click('bulk-all');
    await m.click('bulk-wrong');
    assert.deepEqual(calls, [['answerReviews', ['a', 'b', 'c'], 'wrong', undefined]]);
    assert.ok(m.q('undo-toast')!.textContent!.startsWith('2 flags marked wrong. 2 rows were left out.'));
    assert.deepEqual([...m.q('bulk-left-out')!.querySelectorAll('li')].map((li) => li.dataset.reason), ['senior_only', 'nothing_open']);
    assert.equal(m.q('bulk-row-answers')!.textContent, '0 right, 2 wrong, 0 not answered');
    assert.equal(bar().hidden, true);
    assert.deepEqual(routerCalls, ['refresh']);
    await m.click('undo-toast-undo');
    assert.deepEqual(calls[1], ['answerReviews', ['a'], null, ['f1', 'f2']]);
    assert.equal(m.q('bulk-row-answers')!.textContent, '0 right, 0 wrong, 2 not answered');
  });

  it('on AI moderation: a row the server names in neither list had an answer already', async () => {
    reply = (_n, [ids, verdict]) => ({ ok: true, data: { signals: (verdict ? ['a'] : (ids as string[])).map((id) => ({ id, verdict })), skipped: verdict ? [{ id: 'b', reason: 'changes_item' }] : [] } });
    await show('ai');
    await m.click('bulk-all');
    await m.click('bulk-right');
    assert.deepEqual(calls, [['answerAiSignals', ['a', 'b', 'c'], 'agree']]);
    assert.deepEqual([...m.q('bulk-left-out')!.querySelectorAll('li')].map((li) => li.dataset.reason), ['changes_item', 'answered']);
    await m.click('undo-toast-undo');
    assert.deepEqual(calls[1], ['answerAiSignals', ['a'], null]);
  });

  it('nothing says that a row was left out for more than not being found', async () => {
    reply = () => ({ ok: true, data: { reviews: [], skipped: [{ id: 'a', reason: 'not_found' }] } });
    await show('review', ['a']);
    await m.click('bulk-all');
    await m.click('bulk-wrong');
    assert.equal(m.q('bulk-left-out')!.querySelector('li')!.textContent, en.bulkAnswers.why.not_found.replace('{count}', '1'));
    assertNoElement(m.q('undo-toast'), 'nothing to undo');
  });

  it('a failure keeps the selection; an admin-api that cannot do it yet says so', async () => {
    for (const [status, text] of [[500, en.bulkAnswers.failed], [404, en.bulkAnswers.notYet]] as const) {
      reply = () => ({ ok: false, status, error: 'x' });
      await show('review');
      await m.click('bulk-all');
      await m.click('bulk-wrong');
      assert.ok(m.q('bulk-answers-failed')!.textContent!.includes(text));
      assert.equal(bar().dataset.count, '3');
      if (status === 500) await m.unmount();
    }
  });

  it('with nothing that can be answered there is no box and no bar', async () => {
    await show('ai', []);
    assertNoElement(m.q('bulk-answers') ?? m.q('bulk-all-named'));
  });
});
