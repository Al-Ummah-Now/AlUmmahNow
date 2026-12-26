/** The review page: people say what the check got right, wrong or missed, in every state; an older admin-api asks nothing. */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { UndoToastProvider } from '../src/components/undo/UndoToast';

(globalThis as unknown as { React: unknown }).React = React;

type Reply = { ok: boolean; status?: number; error?: string; data?: unknown };
const calls: unknown[][] = [];
let reply: (name: string, args: unknown[]) => Reply = () => ({ ok: true, data: {} });
const record = (name: string) => async (...args: unknown[]) => (calls.push([name, ...args]), reply(name, args));
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), Object.fromEntries(['claimReview', 'decideReview', 'revealReviewItem', 'answerFlags', 'saveMissed', 'removeMissed', 'markReviewClean'].map((n) => [n, record(n)])));
const { ReviewWorkspace } = require('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace') as typeof import('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace');

const AT = '2026-12-20T10:00:00.000Z';
const REVIEW = {
  id: 'r1', subject_type: 'video', subject_id: 'v1', channel_id: 'ch1', owner_id: 'u1', status: 'shadow', mode: 'shadow', timing: 'pre', trigger: null, route: 'hold', risk: 0.5, nsfw: 0, escalate: 0, hold_cause: 'risk', top_category: null, findings_count: 2, partial: 0,
  created_at: AT, checked_at: AT, sla_due_at: null, assigned_to: null, decided_at: null, decided_by: null, decision: null, reason_code: null, note: null, undo_until: null, appeal_of: null, appeal_message: null,
};
const flag = (id: string, extra: object = {}) => ({ id, source: 'metadata', category: 'spam', score: 0.4, at_ms: null, end_ms: null, media_key: null, text: 'words', quran_ref: null, model: 'm', rationale: null, answer: null, earlier_answer: null, ...extra });
const mine = (answer: 'right' | 'wrong') => ({ answer, reason: null, answered_at: AT, answered_by_me: true });
const NEW = { answers: { right: 0, wrong: 0, open: 2 }, missed: [], clean: null };

describe('answers on the review page', () => {
  let dom: JSDOM;
  let unmount = async () => {};
  before(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLInputElement', 'getComputedStyle'])
      Object.defineProperty(g, k, { value: (dom.window as unknown as Record<string, unknown>)[k], configurable: true, writable: true });
    g.IS_REACT_ACT_ENVIRONMENT = true;
  });
  after(() => dom.window.close());
  beforeEach(() => {
    calls.length = 0;
    routerCalls.length = 0;
    reply = (name, [, which, answer]) => ({ ok: true, data: name === 'answerFlags' ? { findings: (which === 'all' ? ['b'] : (which as string[])).map((id) => ({ id, answer })), answers: {} } : {} });
  });
  afterEach(() => unmount());

  async function show({ review = {}, findings = [flag('a'), flag('b')], history = [] as object[], more = NEW as object, locale = 'en', props = {} } = {}) {
    const { createRoot } = await import('react-dom/client');
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    const detail = { review: { ...REVIEW, ...review }, findings, history, subject: null, manifestKey: null, ...more } as never;
    const page = React.createElement(ReviewWorkspace, { detail, media: { playUrl: null, videoUrl: null, poster: null }, ...props });
    await React.act(async () =>
      root.render(React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, React.createElement(UndoToastProvider as unknown as React.FC<Record<string, unknown>>, {}, page))),
    );
    unmount = async () => {
      await React.act(async () => root.unmount());
      box.remove();
      unmount = async () => {};
    };
    const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
    const card = (id: string) => box.querySelector<HTMLElement>(`[data-flag="${id}"]`)!;
    const press = (el: Element | null | undefined) => React.act(async () => void el!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    const pressed = (id: string) => ['right', 'wrong'].filter((v) => card(id).querySelector(`[data-testid="review-flag-${v}"]`)!.getAttribute('aria-pressed') === 'true').join();
    const give = (id: string, v: 'right' | 'wrong') => press(card(id).querySelector(`[data-testid="review-flag-${v}"]`));
    return { box, all, card, press, pressed, give };
  }

  for (const [status, extra] of Object.entries({ shadow: {}, in_review: { mode: 'enforce' }, approved: { mode: 'enforce', decision: 'approve', decided_at: AT }, rejected: { mode: 'enforce', decision: 'reject', decided_at: AT }, appealed: { mode: 'enforce' }, post_review: { mode: 'enforce' } })) {
    it(`can be given, changed and taken back on a review that is ${status}`, async () => {
      const p = await show({ review: { status, ...extra } });
      await p.give('a', 'wrong');
      assert.equal(p.pressed('a'), 'wrong');
      await p.give('a', 'right');
      assert.equal(p.pressed('a'), 'right');
      await p.give('a', 'right');
      assert.equal(p.pressed('a'), '');
      assert.deepEqual(calls.map((c) => c.slice(0, 4)), [['answerFlags', 'r1', ['a'], 'wrong'], ['answerFlags', 'r1', ['a'], 'right'], ['answerFlags', 'r1', ['a'], null]]);
    });
  }

  it('one that was not saved is not shown as given', async () => {
    reply = () => ({ ok: false, status: 500, error: 'x' });
    const p = await show();
    await p.give('a', 'wrong');
    assert.equal(p.pressed('a'), '');
    assert.equal(p.all('review-flag-failed').length, 1);
  });

  it('"All wrong" fills only the open ones, and Undo takes back exactly those', async () => {
    const p = await show({ findings: [flag('a', { answer: mine('right') }), flag('b'), flag('c')] });
    reply = (_n, [, which, answer]) => ({ ok: true, data: { findings: (which === 'all' ? ['b', 'c'] : (which as string[])).map((id) => ({ id, answer })), answers: {} } });
    await p.press(p.all('review-all-wrong')[0]);
    assert.deepEqual(['a', 'b', 'c'].map(p.pressed), ['right', 'wrong', 'wrong']);
    const undo = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo');
    await p.press(undo);
    assert.deepEqual(['a', 'b', 'c'].map(p.pressed), ['right', '', '']);
    assert.deepEqual(calls.map((c) => c.slice(2, 4)), [['all', 'wrong'], [['b', 'c'], null]]);
  });

  it('something missed can be said with no findings; child safety is not in the list and has its own way', async () => {
    const p = await show({ findings: [], props: { childSafetyHref: '/moderation/csam?prefill=x' } });
    await p.press(p.all('review-missed-open')[0]);
    const form = p.all('review-missed-form')[0]!;
    assert.equal(p.all('review-missed-child-safety')[0]!.querySelector('a')!.getAttribute('href'), '/moderation/csam?prefill=x');
    const options = [...form.querySelectorAll('[role="option"]')].map((o) => o.textContent!);
    assert.ok(options.length > 5);
    assert.deepEqual(options.filter((o) => /child|minor/i.test(o)), []);
    assert.equal((p.all('review-missed-save')[0] as HTMLButtonElement).disabled, true);
  });

  it('what was missed can be taken back', async () => {
    const p = await show({ more: { ...NEW, missed: [{ id: 'm1', category: 'spam', at_ms: 5000, note: 'n', answered_at: AT, answered_by_me: true }] } });
    await p.press(p.all('review-missed-remove')[0]);
    assert.deepEqual(calls, [['removeMissed', 'r1', 'm1']]);
    assert.deepEqual(routerCalls, ['refresh']);
  });

  it('"Nothing was missed" is for something the check let through', async () => {
    const passed = { status: 'approved', mode: 'enforce', route: 'approve', hold_cause: null };
    let p = await show({ review: passed, findings: [] });
    await p.press(p.all('review-clean')[0]);
    assert.deepEqual(calls, [['markReviewClean', 'r1', true]]);
    await unmount();
    p = await show({ review: passed, findings: [], more: { ...NEW, clean: { answered_at: AT, answered_by_me: true } } });
    assert.equal(p.all('review-clean').length, 0);
    assert.equal(p.all('review-clean-undo').length, 1);
    await unmount();
    p = await show();
    assert.equal(p.all('review-clean').length, 0);
  });

  it('an older admin-api, which takes no answers, is asked for none', async () => {
    const p = await show({ more: {} });
    assert.equal(p.all('review-flag').length, 2);
    for (const id of ['review-flag-right', 'review-all-wrong', 'review-missed-open', 'review-clean']) assert.equal(p.all(id).length, 0, id);
  });

  it('"Only recorded" says that nothing was held and what would have been, with no decision to make', async () => {
    const p = await show();
    assert.match(p.all('review-recorded-only')[0]!.textContent!, /Nothing was held/);
    assert.equal(p.all('review-recorded-only')[0]!.dataset.route, 'hold');
    assert.equal(p.all('review-approve').length, 0);
  });

  it('a decided review says who, when, why and the note, and lists the earlier ones', async () => {
    const decided = { status: 'rejected', mode: 'enforce', decision: 'reject', decided_at: AT, reason_code: 'spam_scam', note: 'Please fix it', decided_by_name: 'Amina', version: 2 };
    const before = { ...REVIEW, id: 'r0', status: 'approved', mode: 'enforce', decision: 'approve', decided_at: '2026-12-01T10:00:00.000Z', decided_by_name: 'Bilal' };
    const p = await show({ review: decided, history: [{ ...REVIEW, ...decided }, before] });
    assert.match(p.all('review-decided')[0]!.textContent!, /Amina[\s\S]*Please fix it/);
    assert.deepEqual(p.all('review-decision-row').map((r) => r.dataset.review), ['r1', 'r0']);
    assert.equal(p.all('review-decision-open')[0]!.getAttribute('href'), '/moderation/review/r0');
    await unmount();
    assert.equal((await show()).all('review-decisions-empty').length, 1);
  });

  it('each reason leads to its evidence on the page', async () => {
    const p = await show();
    for (const a of p.all('review-reason-link')) assert.ok(document.getElementById(a.getAttribute('href')!.slice(1)), a.getAttribute('href')!);
  });
});
