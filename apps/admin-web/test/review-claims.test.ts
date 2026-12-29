/**
 * Two reviewers on one review (issue #1297): the review page and the queue name the video and say who has it and
 * until when, or how it was decided, in both languages; an admin-api without those fields still works.
 */
import { routerCalls, stubModule } from './support/next-navigation-stub';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { JSDOM } from 'jsdom';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { heldByAnother, personIn, reviewConflictOf, reviewName } from '../src/lib/review-names';

// tsx compiles the components' JSX in classic mode: they read the global React
(globalThis as unknown as { React: unknown }).React = React;

// The server actions the page calls, stubbed in the require cache before it loads
const calls: unknown[][] = [];
let answer: unknown = { ok: true, data: {} };
const require = Module.createRequire(__filename);
stubModule(require.resolve('../src/lib/api/review'), {
  claimReview: async (...args: unknown[]) => (calls.push(['claim', ...args]), answer),
  decideReview: async (...args: unknown[]) => (calls.push(['decide', ...args]), answer),
  revealReviewItem: async () => ({ ok: true, data: {} }),
});
const { ReviewWorkspace } = require('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace') as typeof import('../src/app/(protected)/moderation/review/[id]/ReviewWorkspace');

const UNTIL = '2099-12-22T15:32:00.000Z';
const REVIEW = {
  id: 'r1', subject_type: 'video', subject_id: 'v1', channel_id: 'ch1', owner_id: 'u1', status: 'in_review', mode: 'enforce', timing: 'pre', trigger: null, route: null, risk: null, nsfw: 0, escalate: 0,
  hold_cause: null, top_category: null, findings_count: 0, partial: 0, created_at: UNTIL, checked_at: null, sla_due_at: null, assigned_to: null as string | null, decided_at: null, decided_by: null, decision: null,
  reason_code: null, note: null, undo_until: null, appeal_of: null, appeal_message: null,
};
const HELD = { assigned_to: 'rev1', assigned_to_me: false, claim_expires_at: UNTIL, assigned_to_name: 'Amina', assigned_to_name_ar: 'أمينة', version: 2 };

const element = (locale: 'en' | 'ar', extra: object = {}) => {
  const detail = { review: { ...REVIEW, ...extra }, findings: [], history: [], subject: null, manifestKey: null };
  const workspace = React.createElement(ReviewWorkspace, { detail, media: { playUrl: null, videoUrl: null, poster: null } });
  return React.createElement(I18nProvider as unknown as React.FC<Record<string, unknown>>, { locale, theme: 'dark' }, workspace);
};
const page = (locale: 'en' | 'ar', extra?: object) => renderToStaticMarkup(element(locale, extra));
const plain = (html: string) => html.split(/<[^>]*>/).join('');
const button = (html: string, id: string) => new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`).exec(html)?.[0] ?? null;

describe('the review page', () => {
  it('says who else has the review and until when, and offers no decision', () => {
    const en = page('en', HELD);
    assert.match(plain(en), /Being reviewed by Amina until 3:32\sPM/);
    assert.match(plain(page('ar', HELD)), /قيد المراجعة لدى أمينة حتى ٣:٣٢/);
    for (const id of ['review-approve', 'review-reject', 'review-escalate']) assert.match(button(en, id)!, / disabled=""/, id);
    assert.equal(button(en, 'review-claim'), null);
    assert.match(plain(page('en', { ...HELD, assigned_to_name: null, assigned_to_name_ar: null })), /Being reviewed by another reviewer until/);
  });

  it('that the reviewer has, or nobody, can be decided', () => {
    const mine = page('en', { ...HELD, assigned_to_me: true });
    assert.match(mine, /data-testid="review-mine"/);
    const free = page('en');
    assert.ok(button(free, 'review-claim'));
    for (const html of [mine, free]) {
      assert.doesNotMatch(html, /data-testid="review-held"/);
      assert.doesNotMatch(button(html, 'review-approve')!, / disabled/);
    }
  });

  it('is titled by name, in the admin\'s language', () => {
    const names = { title: 'Patience', title_ar: 'الصبر' };
    assert.match(page('ar', names), /<h1[^>]*>الصبر<\/h1>/);
    assert.match(page('en', names), /<h1[^>]*>Patience<\/h1>/);
  });
});

describe('a refused claim or decision', () => {
  let dom: JSDOM;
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
  });

  async function press(locale: 'en' | 'ar', id: string, body: unknown, extra: object = { version: 4 }) {
    const { createRoot } = await import('react-dom/client');
    answer = body;
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    await React.act(async () => root.render(element(locale, extra)));
    const q = (testid: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${testid}"]`);
    await React.act(async () => void q(id)!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })));
    const seen = { held: q('review-held')?.textContent ?? null, decided: q('review-already-decided')?.textContent ?? null, error: q('review-decision-error')?.textContent ?? null, approve: !!q('review-approve'), approveDisabled: !!q('review-approve')?.disabled, edited: q('review-edited')?.textContent ?? null, queue: q('review-edited-queue')?.getAttribute('href') ?? null, focused: !!q('review-edited') && document.activeElement === q('review-edited') };
    await React.act(async () => root.unmount());
    container.remove();
    return seen;
  }
  const refusal = (body: Record<string, unknown>) => ({ ok: false, status: 409, error: 'x', conflict: reviewConflictOf(body) });

  it('a claim someone else won says who and until when, and reads the review again', async () => {
    const seen = await press('en', 'review-claim', refusal({ code: 'claimed', assignedToName: 'Amina', claimExpiresAt: UNTIL }));
    assert.match(seen.held!, /^Being reviewed by Amina until /);
    assert.ok(seen.approveDisabled);
    assert.deepEqual([calls, routerCalls], [[['claim', 'r1']], ['refresh']]);
  });

  it('a decision sends the version it was made on; one already made says by whom', async () => {
    const body = refusal({ code: 'already_decided', decision: 'approve', decidedByName: 'Amina', decidedByNameAr: 'أمينة', decidedAt: UNTIL, version: 5 });
    const seen = await press('en', 'review-approve', body);
    assert.match(seen.decided!, /Amina/);
    assert.equal(seen.error, null);
    assert.deepEqual([calls[0]!.slice(0, 3), calls[0]!.at(-1), routerCalls], [['decide', 'r1', 'approve'], 4, ['refresh']]);
    assert.match((await press('ar', 'review-approve', body)).decided!, /أمينة/);
  });

  it('a post edited since it was opened: says so, offers the queue and no decision', async () => {
    const post = { version: 4, subject_type: 'post', subject_id: 'ch1/p1' };
    for (const [locale, body, words, link] of [
      ['en', {}, /^This post was edited after you opened it\. The new version is being checked\./, /Go to the queue$/],
      ['ar', {}, /^عُدّل هذا المنشور بعد أن فتحته، ويجري الآن فحص النسخة الجديدة\./, /الانتقال إلى قائمة المراجعة$/],
      ['en', { problem: 'nothing_waits' }, /nothing left to decide here\./, /Go to the queue$/],
    ] as const) {
      routerCalls.length = 0;
      const seen = await press(locale, 'review-approve', refusal({ code: 'edited_since', ...body }), post);
      assert.match(seen.edited!, words);
      assert.match(seen.edited!, link);
      assert.equal(seen.queue, '/moderation/review');
      assert.ok(seen.focused, 'the pressed button is gone, so the message has the focus');
      assert.deepEqual([seen.approve, seen.error, routerCalls], [false, null, ['refresh']]);
    }
  });

  it('a review that an edit ended says so when it is opened later, not that it was published', () => {
    const ended = page('en', { subject_type: 'post', subject_id: 'ch1/p1', status: 'shadow' });
    assert.match(ended, /data-testid="review-edited"/);
    for (const id of ['review-approve', 'review-recorded-only']) assert.ok(!ended.includes(`"${id}"`), id);
    assert.match(page('en', { subject_type: 'post', subject_id: 'ch1/p1', status: 'shadow', mode: 'shadow' }), /data-testid="review-recorded-only"/);
  });

  it('sends no version when the admin-api gave none, and any other failure stays an error', async () => {
    const seen = await press('en', 'review-approve', { ok: false, status: 500, error: 'Could not save' }, {});
    assert.equal(calls[0]!.at(-1), undefined);
    assert.deepEqual([seen.error, seen.decided, seen.held, routerCalls], ['Could not save', null, null, []]);
  });
});

describe('review names and refusals', () => {
  it('a name is the one in the page language, else the plain one, else none', () => {
    assert.equal(reviewName({ title: 'A', title_ar: 'ب' }, 'title', 'ar'), 'ب');
    assert.equal(reviewName({ title: 'A', title_ar: ' ' }, 'title', 'ar'), 'A');
    assert.equal(reviewName({}, 'channel_name', 'en'), null);
  });

  it('a claim of an older admin-api, without an end, holds nobody out', () => {
    assert.equal(heldByAnother({ assigned_to: 'rev1' }, 'en'), null);
  });

  it('reads both refusals, and nothing else as one', () => {
    const claimed = reviewConflictOf({ code: 'claimed', assignedToName: 'Amina', assignedToNameAr: 'أمينة', claimExpiresAt: UNTIL })!;
    assert.deepEqual(claimed, { code: 'claimed', by: { name: 'Amina', en: null, ar: 'أمينة' }, until: UNTIL });
    assert.deepEqual([personIn(claimed.by, 'ar'), personIn(claimed.by, 'en')], ['أمينة', 'Amina']);
    assert.deepEqual(reviewConflictOf({ code: 'already_decided', status: 'in_review', decision: null, version: 3 }), { code: 'already_decided', decision: null, by: { name: null, en: null, ar: null }, at: null });
    for (const body of [undefined, {}, { code: 'not_open' }, { code: 'undo_expired' }]) assert.equal(reviewConflictOf(body), null);
  });
});
